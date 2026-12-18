function defineErrors<const T extends Record<number, { name: string; message: string }>>(entries: T) {
  return Object.freeze(entries);
}

export const VAULT_ERROR_BY_CODE = defineErrors({
  1: { name: 'VaultPaused', message: 'Vault is paused by owner kill-switch' },
  2: { name: 'InvalidAmount', message: 'Spend or transfer amount must be positive' },
  3: { name: 'InvalidPolicy', message: 'Agent policy parameters failed contract validation' },
  4: { name: 'InvalidRecipient', message: 'Recipient address cannot be the vault itself' },
  5: { name: 'AgentUnauthorized', message: 'Agent key is not registered or has been revoked' },
  6: { name: 'PolicyExpired', message: 'Agent session key has passed its expiry ledger' },
  7: { name: 'RecipientNotAllowed', message: 'Recipient is not in the agent allowlist' },
  8: { name: 'ExceedsPerTxLimit', message: 'Requested payment exceeds agent max_per_tx limit' },
  9: { name: 'ExceedsWindowLimit', message: 'Requested payment exceeds rolling ledger window budget' },
  10: { name: 'DuplicateInvoice', message: 'Invoice ID was already paid (replay rejected on-chain)' },
  11: { name: 'InsufficientVaultBalance', message: 'Vault token balance is below the requested amount' },
  12: { name: 'ArithmeticOverflow', message: 'Checked arithmetic overflow in contract accounting' },
  13: { name: 'TooManyRecipients', message: 'Allowed recipients list exceeds contract cap (16)' },
});

export type VaultErrorCode = keyof typeof VAULT_ERROR_BY_CODE;
export type VaultErrorName = (typeof VAULT_ERROR_BY_CODE)[VaultErrorCode]['name'];

export class VaultContractError extends Error {
  readonly code: VaultErrorCode;
  readonly variant: VaultErrorName;
  readonly rawDetail: string;

  constructor(code: VaultErrorCode, rawDetail: string) {
    const entry = VAULT_ERROR_BY_CODE[code];
    super(`${entry.name} (#${code}): ${entry.message}`);
    this.name = 'VaultContractError';
    this.code = code;
    this.variant = entry.name;
    this.rawDetail = rawDetail;
  }
}

const CONTRACT_ERROR_PATTERNS: readonly RegExp[] = [
  /Error\(Contract,\s*#(\d+)\)/,
  /contract error #?(\d+)/i,
];

function isVaultErrorCode(code: number): code is VaultErrorCode {
  return Object.prototype.hasOwnProperty.call(VAULT_ERROR_BY_CODE, code);
}

/** Extracts a typed VaultContractError from Soroban RPC simulation or host error text. */
export function parseVaultContractError(detail: string): VaultContractError | null {
  for (const pattern of CONTRACT_ERROR_PATTERNS) {
    const match = pattern.exec(detail);
    if (!match?.[1]) continue;
    const numeric = Number(match[1]);
    if (Number.isInteger(numeric) && isVaultErrorCode(numeric)) {
      return new VaultContractError(numeric, detail);
    }
  }
  return null;
}
