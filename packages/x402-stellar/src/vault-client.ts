import { setTimeout as delay } from 'node:timers/promises';
import {
  Account, Address, BASE_FEE, Contract, Keypair, Networks, TransactionBuilder,
  nativeToScVal, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';
import { z } from 'zod';
import { parseVaultContractError, VaultContractError } from './errors.js';
import {
  explorerTxUrl, HEX_32_BYTES, STELLAR_ADDRESS, STELLAR_CONTRACT,
  type AgentPolicySnapshot, type SpendOutcome, type SpendReceiptSnapshot, type VaultInfoSnapshot,
  networkSchema, type StellarNetwork,
} from './types.js';

export interface Registration {
  agent: string;
  maxPerTxStroops: bigint;
  windowLimitStroops: bigint;
  windowLedgers: number;
  expiresAtLedger: number;
  allowedRecipients: readonly string[];
}

export interface SpendRequest {
  recipient: string;
  amountStroops: bigint;
  invoiceIdHex: string;
  resourceHashHex: string;
}

export interface Confirmation {
  txHash: string;
  ledger: number;
  explorerUrl: string;
}

export type VaultTransaction =
  | { status: 'NOT_FOUND' | 'FAILED'; txHash: string }
  | { status: 'SUCCESS'; txHash: string; ledger: number; invoiceIdHex: string | null };

export interface VaultEvent extends Confirmation {
  kind: string;
  invoiceIdHex?: string;
}

export interface VaultBackend {
  readonly vaultContractId: string;
  readonly network: StellarNetwork;
  readonly rpcUrl: string;
  getLatestLedger(): Promise<number>;
  getVaultInfo(): Promise<VaultInfoSnapshot>;
  getAgentPolicy(agent: string): Promise<AgentPolicySnapshot | null>;
  getReceipt(invoiceIdHex: string): Promise<SpendReceiptSnapshot | null>;
  getTransaction(txHash: string): Promise<VaultTransaction>;
  getRecentEvents?(latestLedger: number): Promise<VaultEvent[]>;
  deposit(from: Keypair, amountStroops: bigint): Promise<Confirmation>;
  withdraw(owner: Keypair, to: string, amountStroops: bigint): Promise<Confirmation>;
  setPaused(owner: Keypair, paused: boolean): Promise<Confirmation>;
  registerAgent(owner: Keypair, policy: Registration): Promise<Confirmation>;
  revokeAgent(owner: Keypair, agent: string): Promise<Confirmation>;
  spend(agent: Keypair, request: SpendRequest): Promise<SpendOutcome>;
}

const address = z.string().regex(STELLAR_ADDRESS);
const u32 = z.number().int().min(0).max(0xffff_ffff);
const amount = z.bigint().nonnegative().max((1n << 127n) - 1n).transform(String);
const count = z.bigint().nonnegative().max(BigInt(Number.MAX_SAFE_INTEGER)).transform(Number);
const hash = z.string().regex(HEX_32_BYTES).toLowerCase();
const contractErrorSchema = z.object({ type: z.literal('contract'), code: u32 });
const bytes32 = z.instanceof(Uint8Array).refine((bytes) => bytes.length === 32)
  .transform((bytes) => Buffer.from(bytes).toString('hex'));
const infoSchema = z.object({
  owner: address, token: z.string().regex(STELLAR_CONTRACT), paused: z.boolean(),
  balance: amount, total_spent: amount, spend_count: count,
}).strict();
const policySchema = z.object({
  policy: z.object({
    active: z.boolean(), max_per_tx: amount, window_limit: amount, window_ledgers: u32,
    window_start_ledger: u32, window_spent: amount, expires_at_ledger: u32,
    allowed_recipients: z.array(address).max(16), total_spent: amount, tx_count: count,
  }).strict(),
  effective_window_spent: amount, remaining_window_budget: amount, is_expired: z.boolean(),
}).strict();
const receiptSchema = z.object({
  agent: address, recipient: address, amount, ledger: u32, resource_hash: bytes32,
}).strict();

function decodeReceipt(invoiceIdHex: string, value: unknown): SpendReceiptSnapshot {
  const r = receiptSchema.parse(value);
  return { invoiceIdHex, agent: r.agent, recipient: r.recipient, amountStroops: r.amount,
    ledger: r.ledger, resourceHashHex: r.resource_hash };
}

function scAddress(value: string) { return new Address(address.parse(value)).toScVal(); }
function scBytes(value: string) { return nativeToScVal(Buffer.from(hash.parse(value), 'hex')); }
function i128(value: bigint) { return nativeToScVal(value, { type: 'i128' }); }

function rpcFailure(response: rpc.DiagnosticEventsInput, contractId: string): Error {
  for (const event of rpc.inspectDiagnosticEvents(response)) {
    if (event.contractId && event.contractId !== contractId) continue;
    for (const item of [...event.topics, event.data]) {
      const result = contractErrorSchema.safeParse(item);
      if (result.success) {
        const error = parseVaultContractError(`Error(Contract, #${result.data.code})`);
        if (error) return error;
      }
    }
  }
  return new Error('Stellar transaction failed');
}

export interface VaultClientOptions {
  rpcUrl: string;
  vaultContractId: string;
  network?: StellarNetwork;
  timeoutMs?: number;
}

export class AgentVaultClient implements VaultBackend {
  readonly vaultContractId: string;
  readonly rpcUrl: string;
  readonly network: StellarNetwork;
  private readonly passphrase: string;
  private readonly contract: Contract;
  private readonly server: rpc.Server;
  private readonly timeoutMs: number;
  private readonly pending = new Map<string, Promise<void>>();

  constructor(options: VaultClientOptions) {
    this.vaultContractId = options.vaultContractId;
    this.contract = new Contract(this.vaultContractId);
    this.network = networkSchema.parse(options.network ?? 'testnet');
    this.passphrase = this.network === 'testnet' ? Networks.TESTNET : Networks.PUBLIC;
    this.timeoutMs = z.number().int().positive().max(300_000).parse(options.timeoutMs ?? 60_000);
    const url = new URL(options.rpcUrl);
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('HTTPS RPC required');
    this.rpcUrl = url.origin;
    this.server = new rpc.Server(options.rpcUrl, { allowHttp: local, timeout: Math.min(this.timeoutMs, 15_000) });
  }

  async getLatestLedger(): Promise<number> {
    return u32.parse((await this.server.getLatestLedger()).sequence);
  }

  private build(source: Account, method: string, args: xdr.ScVal[]) {
    return new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.passphrase })
      .addOperation(this.contract.call(method, ...args)).setTimeout(90).build();
  }

  private async read(method: string, ...args: xdr.ScVal[]): Promise<{ value: unknown; ledger: number }> {
    // Simulation never submits the envelope or consumes a source sequence number.
    const source = new Account(Address.account(new Uint8Array(32)).toString(), '0');
    const sim = await this.server.simulateTransaction(this.build(source, method, args));
    if (rpc.Api.isSimulationError(sim)) throw parseVaultContractError(sim.error) ?? new Error('Vault read failed');
    if (!sim.result || rpc.Api.isSimulationRestore(sim)) throw new Error('Vault read unavailable');
    return { value: scValToNative(sim.result.retval), ledger: u32.parse(sim.latestLedger) };
  }

  async getVaultInfo(): Promise<VaultInfoSnapshot> {
    const { value, ledger } = await this.read('vault_info');
    const v = infoSchema.parse(value);
    return { owner: v.owner, token: v.token, paused: v.paused, balanceStroops: v.balance,
      totalSpentStroops: v.total_spent, spendCount: v.spend_count, latestLedger: ledger };
  }

  async getAgentPolicy(agent: string): Promise<AgentPolicySnapshot | null> {
    const { value } = await this.read('get_agent_policy', scAddress(agent));
    const view = policySchema.nullable().parse(value);
    if (!view) return null;
    const p = view.policy;
    return {
      agent, active: p.active, maxPerTxStroops: p.max_per_tx, windowLimitStroops: p.window_limit,
      windowLedgers: p.window_ledgers, windowStartLedger: p.window_start_ledger,
      windowSpentStroops: p.window_spent, effectiveWindowSpentStroops: view.effective_window_spent,
      remainingWindowBudgetStroops: view.remaining_window_budget, expiresAtLedger: p.expires_at_ledger,
      isExpired: view.is_expired, allowedRecipients: p.allowed_recipients,
      totalSpentStroops: p.total_spent, txCount: p.tx_count,
    };
  }

  async getReceipt(invoiceIdHex: string): Promise<SpendReceiptSnapshot | null> {
    const { value } = await this.read('get_receipt', scBytes(invoiceIdHex));
    return value === null ? null : decodeReceipt(invoiceIdHex.toLowerCase(), value);
  }

  async getTransaction(txHash: string): Promise<VaultTransaction> {
    const tx = await this.server.getTransaction(hash.parse(txHash));
    if (tx.status !== 'SUCCESS') return { status: tx.status, txHash: tx.txHash };
    const envelope = TransactionBuilder.fromXdr(tx.envelopeXdr, this.passphrase);
    const digest = Buffer.from(envelope.hash()).toString('hex');
    const inner = 'innerTransaction' in envelope ? envelope.innerTransaction : envelope;
    const [op] = inner.operations;
    let invoiceIdHex = null;
    // A successful transfer elsewhere, even in the same ledger, cannot prove this spend.
    if (inner.operations.length === 1 && op?.type === 'invokeHostFunction' &&
        op.func.type === 'hostFunctionTypeInvokeContract') {
      const call = op.func.invokeContract;
      const invoice = call.args[3];
      if (Address.fromScAddress(call.contractAddress).toString() === this.vaultContractId &&
          call.functionName.toString() === 'spend' && call.args.length === 5 && invoice?.type === 'scvBytes') {
        invoiceIdHex = bytes32.parse(scValToNative(invoice));
      }
    }
    return { status: 'SUCCESS', txHash: digest, ledger: u32.parse(tx.ledger), invoiceIdHex };
  }

  async getRecentEvents(latestLedger: number): Promise<VaultEvent[]> {
    const { events } = await this.server.getEvents({
      filters: [{ type: 'contract', contractIds: [this.vaultContractId] }],
      startLedger: Math.max(1, latestLedger - 720), limit: 1000,
    });
    return events.slice(-30).reverse().map((event) => {
      const [topic, invoice] = event.topic;
      const kind = topic ? z.string().regex(/^[a-z_]{1,32}$/).parse(scValToNative(topic)) : 'unknown';
      const txHash = hash.parse(event.txHash);
      const base = { kind, ledger: u32.parse(event.ledger), txHash, explorerUrl: explorerTxUrl(txHash, this.network) };
      return kind === 'spend' && invoice ? { ...base, invoiceIdHex: bytes32.parse(scValToNative(invoice)) } : base;
    });
  }

  // A source account can have only one transaction at a given sequence number.
  private async write(signer: Keypair, method: string, ...args: xdr.ScVal[]) {
    const key = signer.publicKey();
    const previous = this.pending.get(key) ?? Promise.resolve();
    const work = previous.then(() => this.submit(signer, method, args));
    const tail = work.then(() => {}, () => {});
    this.pending.set(key, tail);
    try {
      return await work;
    } finally {
      if (this.pending.get(key) === tail) this.pending.delete(key);
    }
  }

  private async submit(signer: Keypair, method: string, args: xdr.ScVal[]) {
    const account = await this.server.getAccount(signer.publicKey());
    const prepared = await this.server.prepareTransaction(this.build(account, method, args)).catch((error: unknown) => {
      if (error instanceof Error) throw parseVaultContractError(error.message) ?? error;
      throw error;
    });
    prepared.sign(signer);
    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === 'ERROR') throw rpcFailure(sent, this.vaultContractId);
    if (sent.status === 'TRY_AGAIN_LATER') throw new Error('Stellar RPC busy');
    const txHash = Buffer.from(prepared.hash()).toString('hex');
    if (sent.hash !== txHash) throw new Error('Submission hash mismatch');
    const deadline = Date.now() + this.timeoutMs;
    do {
      const tx = await this.server.getTransaction(txHash);
      if (tx.status === 'FAILED') throw rpcFailure(tx, this.vaultContractId);
      if (tx.status === 'SUCCESS') {
        const envelope = TransactionBuilder.fromXdr(tx.envelopeXdr, this.passphrase);
        if (Buffer.from(envelope.hash()).toString('hex') !== txHash) throw new Error('Confirmation hash mismatch');
        const confirmation = { txHash, ledger: u32.parse(tx.ledger), explorerUrl: explorerTxUrl(txHash, this.network) };
        return { confirmation, value: tx.returnValue };
      }
      await delay(Math.min(1000, Math.max(0, deadline - Date.now())));
    } while (Date.now() < deadline);
    throw new Error(`Transaction confirmation timed out: ${txHash}`);
  }

  async deposit(from: Keypair, amountStroops: bigint) {
    return (await this.write(from, 'deposit', scAddress(from.publicKey()), i128(amountStroops))).confirmation;
  }

  async withdraw(owner: Keypair, to: string, amountStroops: bigint) {
    return (await this.write(owner, 'withdraw', scAddress(to), i128(amountStroops))).confirmation;
  }

  async setPaused(owner: Keypair, paused: boolean) {
    return (await this.write(owner, 'set_paused', xdr.ScVal.scvBool(paused))).confirmation;
  }

  async registerAgent(owner: Keypair, p: Registration) {
    return (await this.write(owner, 'register_agent', scAddress(p.agent), i128(p.maxPerTxStroops),
      i128(p.windowLimitStroops), xdr.ScVal.scvU32(u32.parse(p.windowLedgers)),
      xdr.ScVal.scvU32(u32.parse(p.expiresAtLedger)), xdr.ScVal.scvVec(p.allowedRecipients.map(scAddress)))).confirmation;
  }

  async revokeAgent(owner: Keypair, agent: string) {
    return (await this.write(owner, 'revoke_agent', scAddress(agent))).confirmation;
  }

  async spend(agent: Keypair, request: SpendRequest): Promise<SpendOutcome> {
    const { recipient, amountStroops, invoiceIdHex, resourceHashHex } = request;
    try {
      const { confirmation, value } = await this.write(agent, 'spend', scAddress(agent.publicKey()),
        scAddress(recipient), i128(amountStroops), scBytes(invoiceIdHex), scBytes(resourceHashHex));
      const receipt = value ? decodeReceipt(invoiceIdHex.toLowerCase(), scValToNative(value)) : await this.getReceipt(invoiceIdHex);
      if (!receipt || receipt.agent !== agent.publicKey() || receipt.ledger !== confirmation.ledger ||
          receipt.amountStroops !== String(amountStroops) || receipt.recipient !== recipient ||
          receipt.resourceHashHex !== resourceHashHex.toLowerCase()) throw new Error('Unexpected spend receipt');
      return { kind: 'paid', ...confirmation, receipt };
    } catch (error) {
      if (!(error instanceof VaultContractError)) throw error;
      return { kind: 'rejected', code: error.code, variant: error.variant, message: error.message };
    }
  }
}
