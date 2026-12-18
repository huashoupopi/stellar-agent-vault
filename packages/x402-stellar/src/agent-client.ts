import type { Keypair } from '@stellar/stellar-sdk';
import type { SpendOutcome } from './types.js';
import type { VaultBackend } from './vault-client.js';
import { CHALLENGE_HEADER, computeResourceHash, decodeChallengeHeader } from './x402.js';

export interface AgentFetchOptions {
  vaultClient: VaultBackend;
  agentSigner: Keypair;
  method?: 'GET' | 'POST';
  body?: string;
  headers?: Record<string, string>;
  recipient?: string;
  tokenContractId?: string;
  maxAmountStroops?: bigint;
}

type Blocked = Extract<SpendOutcome, { kind: 'rejected' }>;
export type AgentFetchResult =
  | { kind: 'blocked-by-vault'; invoiceIdHex: string; code: Blocked['code']; variant: Blocked['variant']; message: string }
  | { kind: 'fulfilled'; status: number; data: unknown; payment: Extract<SpendOutcome, { kind: 'paid' }> | null };

export async function fetchWithAgentVault(url: string | URL, options: AgentFetchOptions): Promise<AgentFetchResult> {
  const target = new URL(url);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  if (target.protocol !== 'https:' && !(local && target.protocol === 'http:')) {
    throw new Error('Paid requests require HTTPS or loopback HTTP');
  }
  const { method = 'GET', body, vaultClient, agentSigner } = options;
  const headers = new Headers(options.headers);
  if (headers.has('X-Payment-Tx') || headers.has('X-Payment-Invoice')) throw new Error('Reserved proof headers');
  if (body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const send = () => fetch(target, {
    method, headers, redirect: 'error', signal: AbortSignal.timeout(30_000),
    ...(body !== undefined ? { body } : {}),
  });
  const res = await send();
  if (res.status !== 402) {
    if (!res.ok) throw new Error(`Unexpected HTTP status ${res.status}`);
    return { kind: 'fulfilled', status: res.status, data: await res.json(), payment: null };
  }
  await res.body?.cancel();
  const invoice = decodeChallengeHeader(res.headers.get(CHALLENGE_HEADER) ?? res.headers.get('Payment-Required') ?? '');
  const resource = target.pathname + target.search;
  if (invoice.vaultContractId !== vaultClient.vaultContractId || invoice.network !== vaultClient.network ||
      (options.tokenContractId !== undefined && invoice.tokenContractId !== options.tokenContractId) ||
      (options.recipient !== undefined && invoice.recipient !== options.recipient)) {
    throw new Error('Unexpected challenge payment target');
  }
  if (invoice.expiresAtUnix <= Date.now() / 1000) throw new Error('Expired payment challenge');
  if (invoice.resource !== resource || invoice.resourceHashHex !== computeResourceHash(method, resource, body)) {
    throw new Error('Challenge does not match the requested resource');
  }
  const amountStroops = BigInt(invoice.amountStroops);
  if (options.maxAmountStroops !== undefined && amountStroops > options.maxAmountStroops) {
    throw new Error('Challenge exceeds requested price');
  }
  const payment = await vaultClient.spend(agentSigner, {
    recipient: invoice.recipient, amountStroops, invoiceIdHex: invoice.invoiceIdHex,
    resourceHashHex: invoice.resourceHashHex,
  });
  if (payment.kind === 'rejected') {
    return { ...payment, kind: 'blocked-by-vault', invoiceIdHex: invoice.invoiceIdHex };
  }
  headers.set('X-Payment-Tx', payment.txHash);
  headers.set('X-Payment-Invoice', invoice.invoiceIdHex);
  const retry = await send();
  if (!retry.ok) throw new Error(`Paid transaction ${payment.txHash} returned HTTP ${retry.status}`);
  return { kind: 'fulfilled', status: retry.status, data: await retry.json(), payment };
}
