import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { Asset, Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { z } from 'zod';
import { AgentVaultClient } from './vault-client.js';

export const TESTNET_RPC = 'https://soroban-testnet.stellar.org';
export const NATIVE_TOKEN = Asset.native().contractId(Networks.TESTNET);
export const envFile = new URL('../../../.env', import.meta.url);

const seed = z.string().refine((value) => StrKey.isValidEd25519SecretSeed(value));
const configSchema = z.object({
  STELLAR_NETWORK_PASSPHRASE: z.literal(Networks.TESTNET),
  STELLAR_RPC_URL: z.literal(TESTNET_RPC),
  VAULT_CONTRACT_ID: z.string().refine((value) => StrKey.isValidContract(value)),
  VAULT_TOKEN_ID: z.literal(NATIVE_TOKEN),
  MERCHANT_PUBLIC: z.string().refine((value) => StrKey.isValidEd25519PublicKey(value)),
  AGENT_SECRET: seed,
  PORT: z.coerce.number().int().min(1).max(65535).default(4020),
});

function environment() {
  return existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : process.env;
}

export function loadAgentConfig(env = environment()) {
  const settings = configSchema.parse(env);
  return {
    vaultClient: new AgentVaultClient({ rpcUrl: TESTNET_RPC, vaultContractId: settings.VAULT_CONTRACT_ID }),
    agentSigner: Keypair.fromSecret(settings.AGENT_SECRET), merchantPublic: settings.MERCHANT_PUBLIC,
    tokenContractId: settings.VAULT_TOKEN_ID, port: settings.PORT,
  };
}

export function loadMerchantConfig() {
  const env = environment();
  const config = loadAgentConfig(env);
  const ownerSigner = Keypair.fromSecret(seed.parse(env.OWNER_SECRET));
  if (ownerSigner.publicKey() === config.agentSigner.publicKey()) throw new Error('Distinct keys required');
  return { ...config, ownerSigner };
}
