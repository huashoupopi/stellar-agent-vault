import { z } from 'zod';

const deploymentSchema = z.object({
  network: z.enum(['testnet', 'mainnet']),
  rpcUrl: z.string(),
  vaultContractId: z.string(),
  tokenContractId: z.string(),
  owner: z.string(),
  agent: z.string(),
  merchant: z.string(),
  explorerUrl: z.string(),
});

const vaultInfoSchema = z.object({
  owner: z.string(),
  token: z.string(),
  paused: z.boolean(),
  balanceStroops: z.string(),
  totalSpentStroops: z.string(),
  spendCount: z.number(),
  latestLedger: z.number(),
});

const agentPolicySchema = z
  .object({
    agent: z.string(),
    active: z.boolean(),
    maxPerTxStroops: z.string(),
    windowLimitStroops: z.string(),
    windowLedgers: z.number(),
    windowStartLedger: z.number(),
    windowSpentStroops: z.string(),
    effectiveWindowSpentStroops: z.string(),
    remainingWindowBudgetStroops: z.string(),
    expiresAtLedger: z.number(),
    isExpired: z.boolean(),
    allowedRecipients: z.array(z.string()),
    totalSpentStroops: z.string(),
    txCount: z.number(),
  })
  .nullable();

const vaultEventSchema = z.object({
  kind: z.string(),
  txHash: z.string(),
  ledger: z.number(),
  invoiceIdHex: z.string().optional(),
  explorerUrl: z.string(),
});

const consoleStateSchema = z.object({
  deployment: deploymentSchema,
  vaultInfo: vaultInfoSchema,
  agentPolicy: agentPolicySchema,
  recentEvents: z.array(vaultEventSchema),
});

const receiptSchema = z.object({
  invoiceIdHex: z.string(),
  agent: z.string(),
  recipient: z.string(),
  amountStroops: z.string(),
  ledger: z.number(),
  resourceHashHex: z.string(),
});

const receiptResponseSchema = z.object({
  receipt: receiptSchema,
});

const paymentSchema = z.object({
  txHash: z.string(),
  ledger: z.number(),
  explorerUrl: z.string(),
  receipt: receiptSchema,
});

const scenarioResponseSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('fulfilled'),
    status: z.number(),
    payment: paymentSchema.optional(),
    body: z.unknown(),
  }),
  z.object({
    kind: z.literal('blocked-by-vault'),
    code: z.number(),
    variant: z.string(),
    message: z.string(),
    invoiceIdHex: z.string().optional(),
  }),
  z.object({
    kind: z.literal('pause-toggled'),
    paused: z.boolean(),
    txHash: z.string(),
    ledger: z.number(),
    explorerUrl: z.string(),
  }),
  z.object({
    kind: z.literal('paid'),
    txHash: z.string(),
    ledger: z.number(),
    explorerUrl: z.string(),
    receipt: receiptSchema,
  }),
]);

export type ConsoleState = z.infer<typeof consoleStateSchema>;
export type SpendReceipt = z.infer<typeof receiptSchema>;
export type ScenarioResponse = z.infer<typeof scenarioResponseSchema>;

export type ScenarioInput =
  | { readonly kind: 'x402-pay' }
  | { readonly kind: 'overspend-attack' }
  | { readonly kind: 'replay-invoice'; readonly invoiceIdHex?: string }
  | { readonly kind: 'toggle-pause'; readonly paused: boolean };

const errorBodySchema = z.object({ error: z.string() });

async function readJsonError(res: Response): Promise<string> {
  try {
    const parsed = errorBodySchema.safeParse(await res.json());
    if (parsed.success) return parsed.data.error;
  } catch {
    // Fall through to HTTP status text.
  }
  return `Request failed with HTTP ${res.status}`;
}

export async function fetchConsoleState(): Promise<ConsoleState> {
  const res = await fetch('/api/console/state', { cache: 'no-store' });
  if (!res.ok) throw new Error(await readJsonError(res));
  return consoleStateSchema.parse(await res.json());
}

export async function runConsoleScenario(input: ScenarioInput): Promise<ScenarioResponse> {
  const res = await fetch('/api/console/scenario', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(await readJsonError(res));
  return scenarioResponseSchema.parse(await res.json());
}

export async function fetchReceipt(invoiceIdHex: string): Promise<SpendReceipt> {
  const res = await fetch(`/api/console/receipt/${encodeURIComponent(invoiceIdHex)}`, {
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(await readJsonError(res));
  return receiptResponseSchema.parse(await res.json()).receipt;
}

const STROOPS_PER_XLM = 10_000_000n;

export function formatXlm(stroops: string): string {
  const value = BigInt(stroops);
  const whole = value / STROOPS_PER_XLM;
  const frac = (value % STROOPS_PER_XLM).toString().padStart(7, '0').replace(/0+$/, '');
  return frac.length > 0 ? `${whole}.${frac}` : `${whole}`;
}

export function shortKey(value: string, head = 6, tail = 6): string {
  if (value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}...${value.slice(-tail)}`;
}
