import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { z } from 'zod';
import { Address, Asset, Keypair, Networks } from '@stellar/stellar-sdk';
import { parseVaultContractError, VAULT_ERROR_BY_CODE, type VaultErrorCode } from './errors.js';
import { explorerTxUrl, type X402Challenge, type SpendOutcome, type SpendReceiptSnapshot } from './types.js';
import { fetchWithAgentVault } from './agent-client.js';
import { handleMcpLine } from './mcp-server.js';
import { createMerchantServer, merchantUrl } from './merchant-server.js';
import type { SpendRequest, VaultBackend, VaultTransaction } from './vault-client.js';
import { computeResourceHash, decodeChallengeHeader, encodeChallengeHeader, generateInvoiceId } from './x402.js';

const contractId = Address.contract(new Uint8Array(32).fill(3)).toString();
const tokenContractId = Asset.native().contractId(Networks.TESTNET);
const merchant = Keypair.random().publicKey();
const quote = '/api/x402/market-quote';
const compute = '/api/x402/compute';
const challenge: X402Challenge = {
  protocol: 'x402-stellar-soroban/v1', network: 'testnet', rpcUrl: 'https://soroban-testnet.stellar.org',
  vaultContractId: contractId, tokenContractId, recipient: merchant, amountStroops: '2000000',
  invoiceIdHex: '01'.repeat(32), resourceHashHex: '02'.repeat(32), resource: quote,
  description: 'XLM price', expiresAtUnix: 2_000_000_000,
};

test('RPC errors match all 13 Rust discriminants, but not host or unknown errors', () => {
  const rust = readFileSync(new URL('../../../contracts/agent-vault/src/errors.rs', import.meta.url), 'utf8');
  const variants = Array.from(rust.matchAll(/(\w+) = (\d+),/g));
  assert.equal(variants.length, 13);
  for (const [, name, code] of variants) {
    for (const text of [`HostError: Error(Contract, #${code})`, `contract error #${code}`]) {
      const error = parseVaultContractError(text);
      assert.equal(error?.variant, name);
      assert.equal(error?.code, Number(code));
      assert.equal(error?.rawDetail, text);
    }
  }
  for (const text of ['Error(Contract, #14)', 'Error(Contract, #0)', 'Error(Auth, #8)', 'timeout']) {
    assert.equal(parseVaultContractError(text), null);
  }
});

test('resource digests bind the normalized method, target and exact bytes; invoice IDs are fresh', () => {
  const digest = computeResourceHash('post', compute, 'abc');
  assert.equal(digest, 'ecfcc25960513f9d4c82ffe217ab435947208506eb2b59230280ed8a42bed6b8');
  assert.equal(digest, computeResourceHash('POST', compute, Buffer.from('abc')));
  assert.notEqual(digest, computeResourceHash('POST', compute, 'abc '));
  assert.notEqual(digest, computeResourceHash('GET', compute, 'abc'));
  assert.notEqual(digest, computeResourceHash('POST', quote, 'abc'));
  assert.match(generateInvoiceId(), /^[0-9a-f]{64}$/);
  assert.notEqual(generateInvoiceId(), generateInvoiceId());
});

test('challenge headers round-trip canonical base64url and strictly validate both directions', () => {
  const encoded = encodeChallengeHeader(challenge);
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeChallengeHeader(encoded), challenge);
  for (const bad of ['', '?!', encoded + '=', encoded + '!', 'e30', 'a'.repeat(16385)]) {
    assert.throws(() => decodeChallengeHeader(bad));
  }
  for (const change of [{ amountStroops: '0' }, { amountStroops: '1.5' }, { amountStroops: '9'.repeat(40) },
    { recipient: 'bad' }, { invoiceIdHex: 'zz' }, { resourceHashHex: 'aa' }, { extra: true }]) {
    const invalid = { ...challenge, ...change };
    assert.throws(() => encodeChallengeHeader(invalid));
    assert.throws(() => decodeChallengeHeader(Buffer.from(JSON.stringify(invalid)).toString('base64url')));
  }
});

const ownerSigner = Keypair.random();
const agentSigner = Keypair.random();
const withKeys = { ownerSigner, agentSigner, merchantPublic: merchant, tokenContractId };

class TestVault implements VaultBackend {
  readonly vaultContractId = contractId;
  readonly rpcUrl = challenge.rpcUrl;
  readonly network: 'testnet' = 'testnet';
  readonly receipts = new Map<string, SpendReceiptSnapshot>();
  readonly transactions = new Map<string, VaultTransaction>();
  readonly attempts: SpendRequest[] = [];
  paused = false;
  ledger = 1234;
  async getLatestLedger() { return this.ledger; }
  async getVaultInfo() {
    return { owner: ownerSigner.publicKey(), token: tokenContractId, paused: this.paused,
      balanceStroops: '1000000000', totalSpentStroops: '0', spendCount: this.receipts.size, latestLedger: this.ledger };
  }
  async getAgentPolicy(agent: string) {
    return { agent, active: true, maxPerTxStroops: '50000000', windowLimitStroops: '120000000',
      windowLedgers: 720, windowStartLedger: 1234, windowSpentStroops: '0', effectiveWindowSpentStroops: '0',
      remainingWindowBudgetStroops: '120000000', expiresAtLedger: 121234, isExpired: false,
      allowedRecipients: [merchant], totalSpentStroops: '0', txCount: this.receipts.size };
  }
  async getReceipt(id: string) { return this.receipts.get(id) ?? null; }
  async getTransaction(txHash: string): Promise<VaultTransaction> {
    return this.transactions.get(txHash) ?? { status: 'NOT_FOUND', txHash };
  }
  private confirm() {
    const txHash = generateInvoiceId();
    return { txHash, explorerUrl: explorerTxUrl(txHash), ledger: ++this.ledger };
  }
  async setPaused(signer: Keypair, paused: boolean) {
    assert.equal(signer.publicKey(), ownerSigner.publicKey());
    this.paused = paused;
    return this.confirm();
  }
  async spend(signer: Keypair, request: SpendRequest): Promise<SpendOutcome> {
    assert.equal(signer.publicKey(), agentSigner.publicKey());
    this.attempts.push(request);
    function reject(code: VaultErrorCode): SpendOutcome {
      const { name, message } = VAULT_ERROR_BY_CODE[code];
      return { kind: 'rejected', code, variant: name, message };
    }
    if (this.paused) return reject(1);
    if (request.amountStroops > 50_000_000n) return reject(8);
    if (this.receipts.has(request.invoiceIdHex)) return reject(10);
    const tx = this.confirm();
    const receipt = { ...request, amountStroops: String(request.amountStroops), agent: signer.publicKey(), ledger: tx.ledger };
    this.receipts.set(request.invoiceIdHex, receipt);
    this.transactions.set(tx.txHash, { ...tx, status: 'SUCCESS', invoiceIdHex: request.invoiceIdHex });
    return { kind: 'paid', ...tx, receipt };
  }
  async deposit(): Promise<never> { throw new Error('Unexpected deposit'); }
  async withdraw(): Promise<never> { throw new Error('Unexpected withdraw'); }
  async registerAgent(): Promise<never> { throw new Error('Unexpected register'); }
  async revokeAgent(): Promise<never> { throw new Error('Unexpected revoke'); }
}

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  return merchantUrl(server);
}

async function fixture(t: TestContext) {
  const vaultClient = new TestVault();
  const server = createMerchantServer({ ...withKeys, vaultClient });
  const paths: string[] = [];
  server.on('request', (req) => paths.push(req.url ?? ''));
  const url = await listen(t, server);
  const options = { vaultClient, agentSigner, tokenContractId, recipient: merchant };
  const scenario = (input: unknown) => post(url + '/api/console/scenario', input);
  return { url, options, vaultClient, paths, scenario };
}

function post(url: string, input: unknown, headers: Record<string, string> = {}) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(input) });
}

async function publicJson(res: Response, status = 200): Promise<unknown> {
  const text = await res.text();
  assert.equal(res.status, status, text);
  for (const secret of [ownerSigner.secret(), agentSigner.secret()]) {
    assert.ok(!text.includes(secret) && !JSON.stringify([...res.headers]).includes(secret), 'Leaked secret');
  }
  assert.doesNotMatch(text, /OWNER_SECRET|AGENT_SECRET|_secretKey|_secretSeed/);
  return JSON.parse(text);
}

test('real HTTP handshake pays once, returns a quote, and exposes its receipt and explorer link', async (t) => {
  const { url, options, vaultClient, paths } = await fixture(t);
  const result = await fetchWithAgentVault(url + quote, options);
  assert.equal(result.kind, 'fulfilled');
  assert.equal(result.status, 200);
  assert.ok(result.payment);
  const { receipt, txHash } = result.payment;
  assert.equal(receipt.amountStroops, '2000000');
  assert.equal(receipt.agent, agentSigner.publicKey());
  assert.equal(receipt.recipient, merchant);
  assert.deepEqual(paths, [quote, quote]);
  assert.equal(vaultClient.attempts.length, 1);
  assert.equal(z.object({ quote: z.object({ pair: z.string() }) }).parse(result.data).quote.pair, 'XLM/USD');
  const lookup = await publicJson(await fetch(`${url}/api/console/receipt/${receipt.invoiceIdHex}`));
  assert.deepEqual(lookup, { receipt });
  const state = z.object({ vaultInfo: z.object({ spendCount: z.literal(1) }),
    agentPolicy: z.object({ agent: z.literal(agentSigner.publicKey()) }),
    deployment: z.object({ owner: z.literal(ownerSigner.publicKey()), merchant: z.literal(merchant) }),
    recentEvents: z.array(z.object({ txHash: z.string(), explorerUrl: z.string() })) });
  const { recentEvents } = state.parse(await publicJson(await fetch(url + '/api/console/state')));
  assert.deepEqual(recentEvents, [{ txHash, explorerUrl: `https://stellar.expert/explorer/testnet/tx/${txHash}` }]);
});

test('POST hashes the original body; overspend goes to the vault with no HTTP retry', async (t) => {
  const { url, paths, options, vaultClient } = await fixture(t);
  const paid = await fetchWithAgentVault(url + compute, { ...options, method: 'POST', body: '{"task": "abc"}' });
  assert.equal(paid.kind, 'fulfilled');
  assert.equal(paid.payment?.receipt.amountStroops, '5000000');
  assert.match(JSON.stringify(paid.data), /ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad/);
  const blocked = await fetchWithAgentVault(url + compute, { ...options, method: 'POST',
    body: JSON.stringify({ task: 'overspend', amountStroops: '100000000' }) });
  assert.equal(blocked.kind, 'blocked-by-vault');
  assert.equal(blocked.code, 8);
  assert.equal(blocked.variant, 'ExceedsPerTxLimit');
  assert.equal(vaultClient.attempts.at(-1)?.amountStroops, 100_000_000n);
  assert.deepEqual(paths, [compute, compute, compute]);
});

test('payment requires a matching successful transaction AND receipt; concurrent retries redeem once', async (t) => {
  const { url, vaultClient } = await fixture(t);
  const bill = await fetch(url + quote);
  assert.equal(bill.status, 402);
  const expected = decodeChallengeHeader(bill.headers.get('x-payment-required') ?? '');
  await publicJson(bill, 402);
  const { invoiceIdHex } = expected;
  const payment = await vaultClient.spend(agentSigner, { invoiceIdHex, amountStroops: 2_000_000n,
    recipient: merchant, resourceHashHex: expected.resourceHashHex });
  assert.equal(payment.kind, 'paid');
  const { txHash, receipt } = payment;
  const redeem = (tx: string) => fetch(url + quote, { headers: { 'X-Payment-Invoice': invoiceIdHex, 'X-Payment-Tx': tx } });
  const other = generateInvoiceId();
  await publicJson(await redeem('bad'), 402);
  await publicJson(await redeem(other), 402);
  vaultClient.transactions.set(other, { status: 'FAILED', txHash: other });
  await publicJson(await redeem(other), 402);
  vaultClient.transactions.set(other, { status: 'SUCCESS', txHash: other, invoiceIdHex: generateInvoiceId(), ledger: receipt.ledger });
  await publicJson(await redeem(other), 402);
  vaultClient.transactions.set(other, { status: 'SUCCESS', txHash, invoiceIdHex, ledger: receipt.ledger });
  await publicJson(await redeem(other), 402);
  vaultClient.receipts.delete(invoiceIdHex);
  await publicJson(await redeem(txHash), 402);
  for (const changed of [{ ledger: receipt.ledger + 1 }, { amountStroops: '1' }, { recipient: agentSigner.publicKey() },
    { resourceHashHex: generateInvoiceId() }, { invoiceIdHex: generateInvoiceId() }]) {
    vaultClient.receipts.set(invoiceIdHex, { ...receipt, ...changed });
    await publicJson(await redeem(txHash), 402);
  }
  vaultClient.receipts.set(invoiceIdHex, receipt);
  const statuses = await Promise.all([redeem(txHash), redeem(txHash)]);
  assert.deepEqual(statuses.map((r) => r.status).sort(), [200, 402]);
  await publicJson(await redeem(txHash), 402);
});

test('console runs all scenarios, rejects unknown replay IDs before spend, and restores payments', async (t) => {
  const { scenario, vaultClient, paths } = await fixture(t);
  const paid = z.object({ kind: z.literal('fulfilled'), payment: z.object({ receipt: z.object({ invoiceIdHex: z.string() }) }) });
  const blocked = z.object({ kind: z.literal('blocked-by-vault'), code: z.number(), variant: z.string() });
  await publicJson(await scenario({ kind: 'replay-invoice', invoiceIdHex: generateInvoiceId() }), 404);
  assert.equal(vaultClient.attempts.length, 0);
  const { payment } = paid.parse(await publicJson(await scenario({ kind: 'x402-pay' })));
  const attack = blocked.parse(await publicJson(await scenario({ kind: 'overspend-attack' })));
  assert.equal(attack.code, 8);
  assert.equal(paths.filter((p) => p === compute).length, 1);
  for (const params of [{}, { invoiceIdHex: payment.receipt.invoiceIdHex }]) {
    const replay = blocked.parse(await publicJson(await scenario({ kind: 'replay-invoice', ...params })));
    assert.equal(replay.code, 10);
    assert.equal(replay.variant, 'DuplicateInvoice');
    assert.equal(vaultClient.attempts.at(-1)?.invoiceIdHex, payment.receipt.invoiceIdHex);
  }
  await publicJson(await scenario({ kind: 'toggle-pause', paused: true }));
  assert.equal(vaultClient.paused, true);
  assert.equal(blocked.parse(await publicJson(await scenario({ kind: 'x402-pay' }))).code, 1);
  await publicJson(await scenario({ kind: 'toggle-pause', paused: false }));
  paid.parse(await publicJson(await scenario({ kind: 'x402-pay' })));
  assert.equal(vaultClient.receipts.size, 2);
});

test('a compute proof cannot be moved to a different body, price or route', async (t) => {
  const { url, vaultClient } = await fixture(t);
  const input = { task: 'first' };
  const response = await post(url + compute, input);
  const { invoiceIdHex, resourceHashHex } = decodeChallengeHeader(response.headers.get('x-payment-required') ?? '');
  await publicJson(response, 402);
  const paid = await vaultClient.spend(agentSigner, { invoiceIdHex, resourceHashHex, recipient: merchant, amountStroops: 5_000_000n });
  assert.equal(paid.kind, 'paid');
  const headers = { 'X-Payment-Tx': paid.txHash, 'X-Payment-Invoice': invoiceIdHex };
  await publicJson(await post(url + compute, { task: 'second' }, headers), 402);
  await publicJson(await post(url + compute, { ...input, amountStroops: 1 }, headers), 402);
  await publicJson(await fetch(url + quote, { headers }), 402);
  await publicJson(await post(url + compute, input, headers));
});

test('untrusted challenges cannot switch vault, chain, price, bytes, recipient or token', async (t) => {
  const vaultClient = new TestVault();
  const valid = { ...challenge, resourceHashHex: computeResourceHash('GET', quote) };
  let invoice = valid;
  const url = await listen(t, createServer((_req, res) => {
    res.writeHead(402, { 'X-Payment-Required': encodeChallengeHeader(invoice) }); res.end();
  }));
  const changes: Partial<X402Challenge>[] = [{ vaultContractId: tokenContractId }, { network: 'mainnet' },
    { expiresAtUnix: 1 }, { recipient: agentSigner.publicKey() }, { tokenContractId: contractId },
    { resourceHashHex: generateInvoiceId() }, { resource: compute }, { amountStroops: '2000001' }];
  for (const change of changes) {
    invoice = { ...valid, ...change };
    await assert.rejects(fetchWithAgentVault(url + quote, { vaultClient, agentSigner, recipient: merchant,
      tokenContractId, maxAmountStroops: 2_000_000n }), /challenge/i);
  }
  assert.equal(vaultClient.attempts.length, 0);
});

test('strict payloads, 64 KiB byte limit, local CORS and sanitized error responses', async (t) => {
  const { url, vaultClient, scenario } = await fixture(t);
  const cors = await fetch(url + quote, { method: 'OPTIONS', headers: { Origin: 'http://localhost:3000' } });
  assert.equal(cors.status, 204);
  assert.equal(cors.headers.get('access-control-allow-origin'), 'http://localhost:3000');
  await publicJson(await post(url + '/api/console/scenario', { kind: 'toggle-pause', paused: true }, { Origin: 'https://localhost.example.org' }), 403);
  assert.equal(vaultClient.paused, false);
  await publicJson(await scenario({ kind: 'toggle-pause', paused: 'false' }), 400);
  await publicJson(await scenario({ kind: 'x402-pay', secret: ownerSigner.secret() }), 400);
  for (const input of [{}, { task: '' }, { task: 'a', extra: true }, { task: 'a', amountStroops: -1 },
    { task: 'a', amountStroops: 3.5 }, { task: 'a', amountStroops: '1e3' }]) {
    await publicJson(await post(url + compute, input), 400);
  }
  const limit = 65_536 - Buffer.byteLength(JSON.stringify({ task: '' }));
  await publicJson(await post(url + compute, { task: 'x'.repeat(limit) }), 402);
  await publicJson(await post(url + compute, { task: 'x'.repeat(limit + 1) }), 413);
  await publicJson(await post(url + compute, { task: '中'.repeat(30_000) }), 413);
  await publicJson(await fetch(url + '/api/console/receipt/bad'), 400);
  await publicJson(await fetch(url + '/api/console/receipt/' + generateInvoiceId()), 404);
  vaultClient.getVaultInfo = async () => { throw new Error(`OWNER_SECRET=${ownerSigner.secret()}`); };
  await publicJson(await fetch(url + '/api/console/state'), 502);
});

test('MCP handshake, tools, local paid call, policy rejection, and error hygiene', async (t) => {
  const { url, vaultClient } = await fixture(t);
  const load = () => ({ ...withKeys, vaultClient, port: Number(new URL(url).port) });
  const rpc = (method: string, params: unknown = {}) => handleMcpLine(JSON.stringify({ jsonrpc: '2.0', method, params, id: 7 }), load);
  const tool = (name: string, args: unknown) => rpc('tools/call', { name, arguments: args });
  assert.deepEqual(await handleMcpLine('bad json'), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  assert.match(JSON.stringify(await rpc('initialize', { protocolVersion: '2025-06-18' })), /2025-06-18/);
  assert.equal(await handleMcpLine('{"jsonrpc":"2.0","method":"notifications/initialized"}'), undefined);
  const list = z.object({ result: z.object({ tools: z.array(z.object({ name: z.string() })) }) }).parse(await rpc('tools/list'));
  assert.deepEqual(list.result.tools.map((entry) => entry.name), ['agent_vault_status', 'x402_paid_request']);
  assert.match(JSON.stringify(await tool('agent_vault_status', {})), /remainingWindowBudgetStroops/);
  assert.match(JSON.stringify(await tool('x402_paid_request', { resource: 'market-quote' })), /fulfilled/);
  assert.match(JSON.stringify(await tool('x402_paid_request', { resource: 'compute', task: 'test', amountStroops: 100_000_000 })), /ExceedsPerTxLimit/);
  assert.match(JSON.stringify(await tool('x402_paid_request', { url: 'https://example.org' })), /-32602/);
  assert.match(JSON.stringify(await rpc('unknown')), /-32601/);
  assert.equal(vaultClient.receipts.size, 1);
  vaultClient.getVaultInfo = async () => { throw new Error(agentSigner.secret()); };
  const error = JSON.stringify(await tool('agent_vault_status', {}));
  assert.match(error, /"isError":true/);
  assert.ok(!error.includes(agentSigner.secret()));
});
