import { z } from 'zod';
import type { VaultErrorCode, VaultErrorName } from './errors.js';

export const HEX_32_BYTES = /^[0-9a-f]{64}$/i;
export const STELLAR_ACCOUNT = /^G[A-Z2-7]{55}$/;
export const STELLAR_CONTRACT = /^C[A-Z2-7]{55}$/;
export const STELLAR_ADDRESS = /^[GC][A-Z2-7]{55}$/;
export const networkSchema = z.enum(['testnet', 'mainnet']);
export type StellarNetwork = z.infer<typeof networkSchema>;

export const positiveStroopsSchema = z.string()
  .refine((value) => /^[1-9]\d{0,38}$/.test(value) && BigInt(value) < 2n ** 127n,
    'Expected a positive i128 amount in stroops');

export const stroopsSchema = z
  .string()
  .regex(/^\d+$/, 'Amount must be a non-negative integer string in stroops')
  .transform((v) => BigInt(v));

export const x402ChallengeSchema = z.object({
  protocol: z.literal('x402-stellar-soroban/v1'),
  network: networkSchema,
  rpcUrl: z.string().url(),
  vaultContractId: z.string().regex(STELLAR_CONTRACT, 'Invalid Soroban contract ID'),
  tokenContractId: z.string().regex(STELLAR_CONTRACT, 'Invalid SAC token contract ID'),
  recipient: z.string().regex(STELLAR_ADDRESS, 'Invalid Stellar recipient address'),
  amountStroops: positiveStroopsSchema,
  invoiceIdHex: z.string().regex(HEX_32_BYTES, '32-byte hex invoice ID required'),
  resourceHashHex: z.string().regex(HEX_32_BYTES, '32-byte hex resource hash required'),
  resource: z.string().min(1),
  description: z.string().min(1),
  expiresAtUnix: z.number().int().safe().positive(),
}).strict();

export type X402Challenge = z.infer<typeof x402ChallengeSchema>;

export interface VaultInfoSnapshot {
  readonly owner: string;
  readonly token: string;
  readonly paused: boolean;
  readonly balanceStroops: string;
  readonly totalSpentStroops: string;
  readonly spendCount: number;
  readonly latestLedger: number;
}

export interface AgentPolicySnapshot {
  readonly agent: string;
  readonly active: boolean;
  readonly maxPerTxStroops: string;
  readonly windowLimitStroops: string;
  readonly windowLedgers: number;
  readonly windowStartLedger: number;
  readonly windowSpentStroops: string;
  readonly effectiveWindowSpentStroops: string;
  readonly remainingWindowBudgetStroops: string;
  readonly expiresAtLedger: number;
  readonly isExpired: boolean;
  readonly allowedRecipients: readonly string[];
  readonly totalSpentStroops: string;
  readonly txCount: number;
}

export interface SpendReceiptSnapshot {
  readonly invoiceIdHex: string;
  readonly agent: string;
  readonly recipient: string;
  readonly amountStroops: string;
  readonly ledger: number;
  readonly resourceHashHex: string;
}

export type SpendOutcome =
  | {
      readonly kind: 'paid';
      readonly txHash: string;
      readonly ledger: number;
      readonly receipt: SpendReceiptSnapshot;
      readonly explorerUrl: string;
    }
  | {
      readonly kind: 'rejected';
      readonly code: VaultErrorCode;
      readonly variant: VaultErrorName;
      readonly message: string;
    };

export type VerificationResult =
  | {
      readonly kind: 'verified';
      readonly txHash: string;
      readonly receipt: SpendReceiptSnapshot;
    }
  | {
      readonly kind: 'invalid';
      readonly reason: string;
    };

export const STROOPS_PER_XLM = 10_000_000n;

export function formatXlm(stroops: bigint | string): string {
  const value = typeof stroops === 'string' ? BigInt(stroops) : stroops;
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / STROOPS_PER_XLM;
  const frac = (abs % STROOPS_PER_XLM).toString().padStart(7, '0').replace(/0+$/, '');
  const prefix = negative ? '-' : '';
  return frac.length > 0 ? `${prefix}${whole}.${frac} XLM` : `${prefix}${whole} XLM`;
}

export function explorerTxUrl(txHash: string, network: 'testnet' | 'mainnet' = 'testnet'): string {
  const segment = network === 'mainnet' ? 'public' : 'testnet';
  return `https://stellar.expert/explorer/${segment}/tx/${txHash}`;
}

export function explorerContractUrl(
  contractId: string,
  network: 'testnet' | 'mainnet' = 'testnet',
): string {
  const segment = network === 'mainnet' ? 'public' : 'testnet';
  return `https://stellar.expert/explorer/${segment}/contract/${contractId}`;
}
