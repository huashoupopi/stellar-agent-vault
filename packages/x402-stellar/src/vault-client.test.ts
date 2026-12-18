import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import {
  Address, Asset, Keypair, Networks, SorobanDataBuilder, TransactionBuilder,
  nativeToScVal, scValToNative, scvSortedMap, xdr,
} from '@stellar/stellar-sdk';
import { z } from 'zod';
import { AgentVaultClient } from './vault-client.js';
import { merchantUrl } from './merchant-server.js';

const agent = Keypair.random();
const owner = Keypair.random();
const recipient = Keypair.random().publicKey();
const vaultContractId = Address.contract(new Uint8Array(32).fill(17)).toString();
const token = Asset.native().contractId(Networks.TESTNET);
const invoiceIdHex = 'ab'.repeat(32);
const resourceHashHex = 'cd'.repeat(32);
const request = { recipient, amountStroops: 2_000_000n, invoiceIdHex, resourceHashHex };
const ledger = 1999;
const toScAddress = (value: string) => new Address(value).toScVal();
const i128 = (value: bigint) => nativeToScVal(value, { type: 'i128' });
const struct = (fields: Record<string, xdr.ScVal>) => scvSortedMap(Object.entries(fields)
  .map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })));
const receipt = struct({
  agent: toScAddress(agent.publicKey()), recipient: toScAddress(recipient), amount: i128(2_000_000n),
  ledger: xdr.ScVal.scvU32(ledger), resource_hash: nativeToScVal(Buffer.from(resourceHashHex, 'hex')),
});

// Serve real base64 XDR across HTTP, not overrides of Server or the transaction builder.
async function rpcFixture(t: TestContext) {
  const reads = new Map<string, xdr.ScVal>();
  const submitted: { method: string; args: unknown[]; source: string }[] = [];
  const rpcState = { error: '', status: 'SUCCESS', notFound: 0, polls: 0 };
  const confirmed = new Map<string, { envelopeXdr: string; resultMetaXdr: string }>();
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const piece of req) body += piece;
    const { id, method, params } = z.object({ id: z.unknown(), method: z.string(), params: z.unknown() }).parse(JSON.parse(body));
    const reply = (result: unknown) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    };
    if (method === 'getEvents') {
      assert.deepEqual(params, { filters: [{ type: 'contract', contractIds: [vaultContractId] }],
        startLedger: ledger - 720, pagination: { limit: 1000 } });
      return reply({ events: [{ type: 'contract', contractId: vaultContractId, ledger, txHash: '12'.repeat(32),
        topic: [xdr.ScVal.scvSymbol('spend').toXdr('base64'), nativeToScVal(Buffer.from(invoiceIdHex, 'hex')).toXdr('base64')],
        value: receipt.toXdr('base64') }] });
    }
    if (method === 'getLedgerEntries') {
      const { keys: [key] } = z.object({ keys: z.tuple([z.string()]) }).parse(params);
      const accountKey = xdr.LedgerKey.fromXdr(key, 'base64');
      assert.equal(accountKey.type, 'account');
      const val = xdr.LedgerEntryData.account(new xdr.AccountEntry({
        accountId: accountKey.account.accountId, balance: 1_000_000_000n, seqNum: BigInt(42 + submitted.length),
        numSubEntries: 0, inflationDest: null, flags: 0, homeDomain: '', thresholds: new Uint8Array(4),
        signers: [], ext: xdr.AccountEntryExt.v0(),
      }));
      return reply({ latestLedger: ledger, entries: [{ key, xdr: val.toXdr('base64') }] });
    }
    if (method === 'getTransaction') {
      const { hash } = z.object({ hash: z.string() }).parse(params);
      const saved = confirmed.get(hash);
      rpcState.polls++;
      if (!saved || rpcState.polls <= rpcState.notFound) return reply({ status: 'NOT_FOUND' });
      const resultXdr = new xdr.TransactionResult({ feeCharged: 100n, result: xdr.TransactionResultResult.txSuccess([]),
        ext: xdr.TransactionResultExt.v0() }).toXdr('base64');
      return reply({ ...saved, ledger, status: rpcState.status, resultXdr });
    }
    const { transaction } = z.object({ transaction: z.string() }).parse(params);
    const tx = TransactionBuilder.fromXdr(transaction, Networks.TESTNET);
    assert.ok(!('innerTransaction' in tx));
    const [op] = tx.operations;
    assert.ok(op?.type === 'invokeHostFunction' && op.func.type === 'hostFunctionTypeInvokeContract');
    const call = op.func.invokeContract;
    const fn = call.functionName.toString();
    assert.equal(Address.fromScAddress(call.contractAddress).toString(), vaultContractId);
    const value = reads.get(fn) ?? (fn === 'spend' ? receipt : xdr.ScVal.scvVoid());
    if (method === 'simulateTransaction') {
      assert.equal(tx.signatures.length, 0);
      if (rpcState.error) return reply({ error: rpcState.error, latestLedger: ledger });
      return reply({ latestLedger: ledger, minResourceFee: '1000',
        transactionData: new SorobanDataBuilder().setResourceFee(1000).build().toXdr('base64'),
        results: [{ xdr: value.toXdr('base64'), auth: [] }] });
    }
    assert.equal(method, 'sendTransaction');
    assert.equal(tx.signatures.length, 1);
    const [signature] = tx.signatures;
    assert.ok(signature && Keypair.fromPublicKey(tx.source).verify(tx.hash(), signature.signature.value));
    const hash = Buffer.from(tx.hash()).toString('hex');
    const meta = xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({
      ext: xdr.ExtensionPoint.v0(), txChangesAfter: [], txChangesBefore: [], operations: [], events: [], diagnosticEvents: [],
      sorobanMeta: new xdr.SorobanTransactionMetaV2({ ext: xdr.SorobanTransactionMetaExt.v0(), returnValue: value }),
    }));
    submitted.push({ method: fn, source: tx.source, args: call.args.map(scValToNative) });
    confirmed.set(hash, { envelopeXdr: transaction, resultMetaXdr: meta.toXdr('base64') });
    return reply({ hash, status: 'PENDING' });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  const rpcUrl = merchantUrl(server);
  return { vault: new AgentVaultClient({ vaultContractId, rpcUrl }), rpcUrl, reads, submitted, rpcState };
}

test('SDK reads unsigned Soroban structs, preserving i128 precision, Option::None, and strict types', async (t) => {
  const { vault, reads, submitted } = await rpcFixture(t);
  const fields = { balance: i128(9007199254740993n), owner: toScAddress(owner.publicKey()), token: toScAddress(token),
    paused: xdr.ScVal.scvBool(false), total_spent: i128(40n), spend_count: xdr.ScVal.scvU64(1n) };
  reads.set('vault_info', struct(fields));
  assert.deepEqual(await vault.getVaultInfo(), { balanceStroops: '9007199254740993', owner: owner.publicKey(), token,
    paused: false, totalSpentStroops: '40', spendCount: 1, latestLedger: ledger });
  assert.equal(await vault.getAgentPolicy(agent.publicKey()), null);
  assert.equal(await vault.getReceipt(invoiceIdHex), null);
  assert.deepEqual(await vault.getRecentEvents(ledger), [{ kind: 'spend', txHash: '12'.repeat(32), ledger, invoiceIdHex,
    explorerUrl: `https://stellar.expert/explorer/testnet/tx/${'12'.repeat(32)}` }]);
  reads.set('get_agent_policy', struct({
    policy: struct({ active: xdr.ScVal.scvBool(true), allowed_recipients: xdr.ScVal.scvVec([toScAddress(recipient)]),
      expires_at_ledger: xdr.ScVal.scvU32(2000), max_per_tx: i128(50n), total_spent: i128(40n),
      tx_count: xdr.ScVal.scvU64(1n), window_ledgers: xdr.ScVal.scvU32(720), window_start_ledger: xdr.ScVal.scvU32(100),
      window_limit: i128(60n), window_spent: i128(40n) }),
    is_expired: xdr.ScVal.scvBool(false), effective_window_spent: i128(0n), remaining_window_budget: i128(60n),
  }));
  assert.deepEqual(await vault.getAgentPolicy(agent.publicKey()), { agent: agent.publicKey(), active: true,
    allowedRecipients: [recipient], expiresAtLedger: 2000, maxPerTxStroops: '50', totalSpentStroops: '40', txCount: 1,
    windowLedgers: 720, windowStartLedger: 100, windowLimitStroops: '60', windowSpentStroops: '40', isExpired: false,
    effectiveWindowSpentStroops: '0', remainingWindowBudgetStroops: '60' });
  reads.set('vault_info', struct({ ...fields, balance: xdr.ScVal.scvString('123') }));
  await assert.rejects(vault.getVaultInfo(), z.ZodError);
  reads.set('get_receipt', nativeToScVal({ amount: 1n }));
  await assert.rejects(vault.getReceipt(invoiceIdHex), z.ZodError);
  assert.equal(submitted.length, 0);
});

test('SDK submits signed XDR, polls NOT_FOUND, and binds the returned invoice to this vault and hash', async (t) => {
  const { vault, reads, submitted, rpcState, rpcUrl } = await rpcFixture(t);
  rpcState.notFound = 1;
  const result = await vault.spend(agent, request);
  assert.equal(result.kind, 'paid');
  assert.equal(rpcState.polls, 2);
  assert.deepEqual(submitted, [{ method: 'spend', source: agent.publicKey(), args: [agent.publicKey(), recipient,
    2_000_000n, Uint8Array.from(Buffer.from(invoiceIdHex, 'hex')), Uint8Array.from(Buffer.from(resourceHashHex, 'hex'))] }]);
  reads.set('get_receipt', receipt);
  assert.deepEqual(await vault.getReceipt(invoiceIdHex), result.receipt);
  assert.deepEqual(await vault.getTransaction(result.txHash), { status: 'SUCCESS', txHash: result.txHash, ledger, invoiceIdHex });
  const elsewhere = new AgentVaultClient({ rpcUrl, vaultContractId: token });
  assert.deepEqual(await elsewhere.getTransaction(result.txHash), { status: 'SUCCESS', txHash: result.txHash, ledger, invoiceIdHex: null });
  const deposit = await vault.deposit(owner, 1_000_000_000n);
  assert.deepEqual(await vault.getTransaction(deposit.txHash), { status: 'SUCCESS', txHash: deposit.txHash, ledger, invoiceIdHex: null });
  await vault.registerAgent(owner, { agent: agent.publicKey(), maxPerTxStroops: 50_000_000n, windowLimitStroops: 120_000_000n,
    windowLedgers: 720, expiresAtLedger: 120_000 + ledger, allowedRecipients: [recipient] });
  await vault.withdraw(owner, recipient, 100n);
  await vault.revokeAgent(owner, agent.publicKey());
  await vault.setPaused(owner, true);
  assert.deepEqual(submitted.slice(1).map(({ method, source, args }) => [method, source, ...args]), [
    ['deposit', owner.publicKey(), owner.publicKey(), 1_000_000_000n],
    ['register_agent', owner.publicKey(), agent.publicKey(), 50_000_000n, 120_000_000n, 720, 121999, [recipient]],
    ['withdraw', owner.publicKey(), recipient, 100n], ['revoke_agent', owner.publicKey(), agent.publicKey()],
    ['set_paused', owner.publicKey(), true],
  ]);
});

test('real prepareTransaction errors stop before signing; network errors and timeouts are not policy blocks', async (t) => {
  const { vault, rpcState, submitted, rpcUrl } = await rpcFixture(t);
  rpcState.error = 'HostError: Error(Contract, #8)';
  const blocked = await vault.spend(agent, { ...request, amountStroops: 100_000_000n });
  assert.equal(blocked.kind, 'rejected');
  assert.equal(blocked.code, 8);
  rpcState.error = 'HostError: Error(Storage, MissingValue)';
  await assert.rejects(vault.spend(agent, request), /MissingValue/);
  assert.equal(submitted.length, 0);
  rpcState.error = '';
  rpcState.status = 'FAILED';
  await assert.rejects(vault.spend(agent, request), /failed/);
  rpcState.notFound = 999;
  const impatient = new AgentVaultClient({ rpcUrl, vaultContractId, timeoutMs: 200 });
  await assert.rejects(impatient.spend(agent, request), /confirmation timed out/);
});
