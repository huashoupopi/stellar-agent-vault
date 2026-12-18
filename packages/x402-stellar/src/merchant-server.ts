import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Keypair } from '@stellar/stellar-sdk';
import { z } from 'zod';
import { fetchWithAgentVault } from './agent-client.js';
import {
  explorerContractUrl, explorerTxUrl, HEX_32_BYTES, positiveStroopsSchema, STELLAR_ADDRESS, STELLAR_CONTRACT,
  type X402Challenge,
} from './types.js';
import type { VaultBackend, VaultEvent } from './vault-client.js';
import { CHALLENGE_HEADER, computeResourceHash, encodeChallengeHeader, generateInvoiceId, verifyPaymentProof } from './x402.js';

export const QUOTE_PATH = '/api/x402/market-quote';
export const COMPUTE_PATH = '/api/x402/compute';
export const QUOTE_PRICE = 2_000_000n;
export const COMPUTE_PRICE = 5_000_000n;
const BODY_LIMIT = 64 * 1024;
const MAX_INVOICES = 1024;
const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
const hex = z.string().regex(HEX_32_BYTES).toLowerCase();
const proofSchema = z.object({ tx: hex, invoice: hex });
export const computeSchema = z.object({
  task: z.string().max(BODY_LIMIT).refine((value) => value.trim().length > 0),
  amountStroops: z.union([positiveStroopsSchema, z.number().int().safe().positive().transform(String)])
    .default(String(COMPUTE_PRICE)),
}).strict();
const scenarioSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('x402-pay') }).strict(),
  z.object({ kind: z.literal('overspend-attack') }).strict(),
  z.object({ kind: z.literal('replay-invoice'), invoiceIdHex: hex.optional() }).strict(),
  z.object({ kind: z.literal('toggle-pause'), paused: z.boolean() }).strict(),
]);

export interface MerchantOptions {
  vaultClient: VaultBackend;
  tokenContractId: string;
  merchantPublic: string;
  agentSigner: Keypair;
  ownerSigner: Keypair;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > BODY_LIMIT) {
      req.resume();
      throw new HttpError(413, 'Body exceeds 64 KiB');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function parseBody<T extends z.ZodTypeAny>(body: Buffer, schema: T): z.output<T> {
  try {
    return schema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)));
  } catch {
    throw new HttpError(400, 'Invalid request body');
  }
}

function checkOrigin(req: IncomingMessage, res: ServerResponse) {
  const origin = req.headers.origin;
  const localPeer = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
  const originHost = origin?.match(/^https?:\/\/(.+)$/i)?.[1];
  if (!localPeer || !localHost.test(req.headers.host ?? '') ||
      (origin !== undefined && !localHost.test(originHost ?? ''))) {
    throw new HttpError(403, 'Local access only');
  }
  res.setHeader('Vary', 'Origin');
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Payment-Tx, X-Payment-Invoice');
  res.setHeader('Access-Control-Expose-Headers', `${CHALLENGE_HEADER}, Payment-Required`);
}

export function merchantUrl(server: Server): string {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Merchant is not listening on TCP');
  return `http://127.0.0.1:${address.port}`;
}

export function createMerchantServer(options: MerchantOptions): Server {
  const { vaultClient: vault, agentSigner, ownerSigner } = options;
  const merchant = z.string().regex(STELLAR_ADDRESS).parse(options.merchantPublic);
  const tokenContractId = z.string().regex(STELLAR_CONTRACT).parse(options.tokenContractId);
  const agent = agentSigner.publicKey();
  const deployment = {
    network: vault.network, rpcUrl: new URL(vault.rpcUrl).origin, vaultContractId: vault.vaultContractId,
    tokenContractId, owner: ownerSigner.publicKey(), agent, merchant,
    explorerUrl: explorerContractUrl(vault.vaultContractId, vault.network),
  };
  const outstanding = new Map<string, X402Challenge>();
  const recent: VaultEvent[] = [];
  let lastPaidInvoice: string | undefined;
  function record(event: VaultEvent) {
    recent.unshift(event);
    if (event.invoiceIdHex) lastPaidInvoice = event.invoiceIdHex;
    if (recent.length > 30) recent.pop();
  }
  async function recentEvents(ledger: number) {
    const chain = await vault.getRecentEvents?.(ledger) ?? [];
    const byHash = new Map([...recent, ...chain].map((e) => [e.txHash, e]));
    return [...byHash.values()].sort((a, b) => b.ledger - a.ledger).slice(0, 30);
  }

  async function scenario(input: z.infer<typeof scenarioSchema>) {
    switch (input.kind) {
      case 'x402-pay':
      case 'overspend-attack': {
        const attack = input.kind === 'overspend-attack';
        const path = attack ? COMPUTE_PATH : QUOTE_PATH;
        return fetchWithAgentVault(merchantUrl(server) + path, {
          vaultClient: vault, agentSigner, recipient: merchant, tokenContractId,
          maxAmountStroops: attack ? 100_000_000n : QUOTE_PRICE,
          ...(attack ? { method: 'POST', body: JSON.stringify({ task: 'overspend', amountStroops: 100_000_000 }) } : {}),
        });
      }
      case 'replay-invoice': {
        const id = input.invoiceIdHex ?? lastPaidInvoice ??
          (await recentEvents(await vault.getLatestLedger())).find((e) => e.invoiceIdHex)?.invoiceIdHex;
        const receipt = id && await vault.getReceipt(id);
        // Never turn a user-supplied, previously unpaid ID into a new payment.
        if (!receipt || receipt.agent !== agent || receipt.recipient !== merchant || receipt.invoiceIdHex !== id) {
          throw new HttpError(404, 'No matching paid invoice');
        }
        const result = await vault.spend(agentSigner, {
          invoiceIdHex: id, amountStroops: BigInt(receipt.amountStroops), recipient: merchant,
          resourceHashHex: receipt.resourceHashHex,
        });
        return result.kind === 'rejected' ? { ...result, kind: 'blocked-by-vault', invoiceIdHex: id } : result;
      }
      case 'toggle-pause': {
        const tx = await vault.setPaused(ownerSigner, input.paused);
        record({ kind: 'pause_changed', ...tx });
        return { kind: 'pause-toggled', paused: input.paused, ...tx };
      }
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    checkOrigin(req, res);
    const { url: path, method } = req;
    if (method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    const body = await readBody(req);
    if (method === 'GET' && body.length) throw new HttpError(400, 'GET does not take a body');
    if (method === 'POST' && !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
      throw new HttpError(415, 'Expected application/json');
    }
    if (method === 'GET' && path === '/api/console/state') {
      const [vaultInfo, agentPolicy] = await Promise.all([vault.getVaultInfo(), vault.getAgentPolicy(agent)]);
      return json(res, 200, { deployment, vaultInfo, agentPolicy, recentEvents: await recentEvents(vaultInfo.latestLedger) });
    }
    if (method === 'GET' && path?.startsWith('/api/console/receipt/')) {
      const id = hex.safeParse(path.slice('/api/console/receipt/'.length));
      if (!id.success) throw new HttpError(400, 'Invalid invoice ID');
      const receipt = await vault.getReceipt(id.data);
      if (!receipt) throw new HttpError(404, 'Unknown invoice');
      return json(res, 200, { receipt });
    }
    if (method === 'POST' && path === '/api/console/scenario') {
      if (vault.network !== 'testnet') throw new HttpError(403, 'Console writes require Testnet');
      return json(res, 200, await scenario(parseBody(body, scenarioSchema)));
    }
    if (!(method === 'GET' && path === QUOTE_PATH) && !(method === 'POST' && path === COMPUTE_PATH)) {
      throw new HttpError(404, 'Unknown route');
    }
    const compute = path === COMPUTE_PATH ? parseBody(body, computeSchema) : null;
    const amountStroops = compute?.amountStroops ?? String(QUOTE_PRICE);
    const resourceHashHex = computeResourceHash(method, path, body);
    const tx = req.headers['x-payment-tx'];
    const invoice = req.headers['x-payment-invoice'];
    const now = Math.floor(Date.now() / 1000);
    if (tx === undefined && invoice === undefined) {
      for (const [id, item] of outstanding) if (item.expiresAtUnix <= now) outstanding.delete(id);
      if (outstanding.size >= MAX_INVOICES) throw new HttpError(429, 'Too many outstanding invoices');
      const challenge: X402Challenge = {
        protocol: 'x402-stellar-soroban/v1', network: deployment.network, rpcUrl: deployment.rpcUrl,
        vaultContractId: deployment.vaultContractId, tokenContractId, recipient: merchant, amountStroops,
        resource: path, resourceHashHex, invoiceIdHex: generateInvoiceId(), expiresAtUnix: now + 180,
        description: compute ? 'SHA-256 compute task' : 'XLM/USD sample market quote',
      };
      const encoded = encodeChallengeHeader(challenge);
      outstanding.set(challenge.invoiceIdHex, challenge);
      res.setHeader(CHALLENGE_HEADER, encoded);
      res.setHeader('Payment-Required', encoded);
      return json(res, 402, { challenge });
    }
    const proof = proofSchema.safeParse({ tx, invoice });
    if (!proof.success) throw new HttpError(402, 'Invalid payment proof');
    const expected = outstanding.get(proof.data.invoice);
    if (!expected || expected.expiresAtUnix <= now || expected.amountStroops !== amountStroops ||
        expected.resourceHashHex !== resourceHashHex) throw new HttpError(402, 'Invoice does not match request');
    const verified = await verifyPaymentProof(vault, proof.data.tx, expected);
    // Two concurrent retries can both complete RPC verification. Only one may redeem.
    if (verified.kind !== 'verified' || !outstanding.delete(expected.invoiceIdHex)) {
      throw new HttpError(402, 'Invalid or redeemed payment');
    }
    const explorerUrl = explorerTxUrl(verified.txHash, vault.network);
    record({ kind: 'spend', txHash: verified.txHash, ledger: verified.receipt.ledger,
      invoiceIdHex: expected.invoiceIdHex, explorerUrl });
    const payload = compute
      ? { result: { algorithm: 'sha256', digest: createHash('sha256').update(compute.task).digest('hex') } }
      : { quote: { pair: 'XLM/USD', price: '0.1250', source: 'demo', timestampUnix: now } };
    return json(res, 200, { ...payload, payment: { txHash: verified.txHash, receipt: verified.receipt, explorerUrl } });
  }

  const server = createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      if (error instanceof HttpError) json(res, error.status, { error: error.message });
      else json(res, 502, { error: 'Vault request failed' });
    });
  });
  return server;
}
