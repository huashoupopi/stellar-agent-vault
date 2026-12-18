import { createHash, randomBytes } from 'node:crypto';
import { HEX_32_BYTES, x402ChallengeSchema, type X402Challenge, type VerificationResult } from './types.js';
import type { VaultBackend } from './vault-client.js';

export const CHALLENGE_HEADER = 'X-Payment-Required';
const HEADER_LIMIT = 8192;

export function computeResourceHash(method: string, pathname: string, body: string | Uint8Array = ''): string {
  return createHash('sha256').update(`${method.toUpperCase()}\n${pathname}\n`).update(body).digest('hex');
}

export function generateInvoiceId(): string {
  return randomBytes(32).toString('hex');
}

export function encodeChallengeHeader(challenge: X402Challenge): string {
  const value = Buffer.from(JSON.stringify(x402ChallengeSchema.parse(challenge))).toString('base64url');
  if (value.length > HEADER_LIMIT) throw new Error('Challenge too large');
  return value;
}

export function decodeChallengeHeader(value: string): X402Challenge {
  if (value.length > HEADER_LIMIT || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid challenge header');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw new Error('Non-canonical challenge header');
  return x402ChallengeSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
}

export async function verifyPaymentProof(
  vault: Pick<VaultBackend, 'getTransaction' | 'getReceipt' | 'vaultContractId' | 'network'>,
  txHash: string,
  expected: X402Challenge,
): Promise<VerificationResult> {
  if (!HEX_32_BYTES.test(txHash) || expected.network !== vault.network || expected.vaultContractId !== vault.vaultContractId) {
    return { kind: 'invalid', reason: 'Invalid payment target or hash' };
  }
  const tx = await vault.getTransaction(txHash);
  if (tx.status !== 'SUCCESS' || tx.txHash !== txHash || tx.invoiceIdHex !== expected.invoiceIdHex) {
    return { kind: 'invalid', reason: 'Transaction did not pay this invoice' };
  }
  const receipt = await vault.getReceipt(expected.invoiceIdHex);
  if (!receipt || receipt.ledger !== tx.ledger || receipt.invoiceIdHex !== expected.invoiceIdHex ||
      receipt.recipient !== expected.recipient || receipt.amountStroops !== expected.amountStroops ||
      receipt.resourceHashHex !== expected.resourceHashHex) {
    return { kind: 'invalid', reason: 'Receipt does not match the invoice' };
  }
  return { kind: 'verified', txHash, receipt };
}
