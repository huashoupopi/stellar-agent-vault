import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import type { Keypair } from '@stellar/stellar-sdk';
import { z } from 'zod';
import { fetchWithAgentVault } from './agent-client.js';
import { COMPUTE_PATH, QUOTE_PATH, QUOTE_PRICE, computeSchema } from './merchant-server.js';
import { loadAgentConfig } from './testnet.js';
import type { VaultBackend } from './vault-client.js';

const tools = [
  {
    name: 'agent_vault_status', description: 'Read Testnet vault state and the current agent policy.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'x402_paid_request', description: 'Spend Testnet XLM on a local market quote (0.2 XLM) or compute task (default 0.5 XLM).',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        resource: { type: 'string', enum: ['market-quote', 'compute'], default: 'market-quote' },
        task: { type: 'string', description: 'Required for compute.' },
        amountStroops: { type: ['integer', 'string'], description: 'Optional compute price in stroops.' },
      },
    },
  },
];
const message = z.object({
  jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number().int().safe()]).optional(),
  method: z.string(), params: z.unknown().optional(),
});
const call = z.discriminatedUnion('name', [
  z.object({ name: z.literal('agent_vault_status'), arguments: z.object({}).strict().default({}) }),
  z.object({ name: z.literal('x402_paid_request'), arguments: z.union([
    z.object({ resource: z.literal('market-quote').default('market-quote') }).strict(),
    computeSchema.extend({ resource: z.literal('compute') }),
  ]).default({}) }),
]);

interface McpConfig {
  vaultClient: VaultBackend;
  agentSigner: Keypair;
  merchantPublic: string;
  tokenContractId: string;
  port: number;
}

async function runTool(input: z.output<typeof call>, config: McpConfig) {
  const { vaultClient, agentSigner, merchantPublic, tokenContractId, port } = config;
  if (input.name === 'agent_vault_status') {
    const [vaultInfo, agentPolicy] = await Promise.all([
      vaultClient.getVaultInfo(), vaultClient.getAgentPolicy(agentSigner.publicKey()),
    ]);
    return { vaultInfo, agentPolicy };
  }
  const args = input.arguments;
  const url = `http://127.0.0.1:${port}`;
  const options = { vaultClient, agentSigner, recipient: merchantPublic, tokenContractId };
  if (args.resource === 'market-quote') {
    return fetchWithAgentVault(url + QUOTE_PATH, { ...options, maxAmountStroops: QUOTE_PRICE });
  }
  return fetchWithAgentVault(url + COMPUTE_PATH, {
    ...options, method: 'POST', maxAmountStroops: BigInt(args.amountStroops),
    body: JSON.stringify({ task: args.task, amountStroops: args.amountStroops }),
  });
}

function failure(id: string | number | null, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export async function handleMcpLine(line: string, load: () => McpConfig = loadAgentConfig) {
  if (Buffer.byteLength(line) > 65_536) return failure(null, -32600, 'Message too large');
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return failure(null, -32700, 'Parse error'); }
  const request = message.safeParse(raw);
  if (!request.success) return failure(null, -32600, 'Invalid request');
  const { id, method, params } = request.data;
  if (id === undefined) return;
  const response = { jsonrpc: '2.0', id };
  switch (method) {
    case 'initialize': {
      const init = z.object({ protocolVersion: z.string().optional() }).safeParse(params ?? {});
      if (!init.success) return failure(id, -32602, 'Invalid parameters');
      const version = init.data.protocolVersion;
      const protocolVersion = version && ['2024-11-05', '2025-03-26', '2025-06-18'].includes(version) ? version : '2025-11-25';
      return { ...response, result: { protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'agent-vault', version: '0.1.0' } } };
    }
    case 'tools/list': return { ...response, result: { tools } };
    case 'tools/call': {
      const input = call.safeParse(params);
      if (!input.success) return failure(id, -32602, 'Unknown tool or invalid arguments');
      try {
        const data = await runTool(input.data, load());
        return { ...response, result: { content: [{ type: 'text', text: JSON.stringify(data) }],
          isError: 'kind' in data && data.kind === 'blocked-by-vault' } };
      } catch {
        return { ...response, result: { content: [{ type: 'text', text: 'Vault tool unavailable' }], isError: true } };
      }
    }
    default: return failure(id, -32601, 'Method not found');
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const response = await handleMcpLine(line);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  }
}
