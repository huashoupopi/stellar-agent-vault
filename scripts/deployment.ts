import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { StrKey } from '@stellar/stellar-sdk';
import { z } from 'zod';
import { HEX_32_BYTES } from '../packages/x402-stellar/src/types.js';
import { NATIVE_TOKEN, TESTNET_RPC } from '../packages/x402-stellar/src/testnet.js';

export const deploymentFile = new URL('../deployment.json', import.meta.url);
const publicKey = z.string().refine((key) => StrKey.isValidEd25519PublicKey(key));
const hash = z.string().regex(HEX_32_BYTES);
export const publicDeployment = z.object({
  network: z.literal('testnet'), rpcUrl: z.literal(TESTNET_RPC),
  vaultContractId: z.string().refine((id) => StrKey.isValidContract(id)),
  tokenContractId: z.literal(NATIVE_TOKEN), owner: publicKey, agent: publicKey, merchant: publicKey,
  deployedAt: z.string().datetime(), expiresAtLedger: z.number().int().positive(),
  txHashes: z.object({ deposit: hash, registerAgent: hash }).strict(),
  demo: z.object({
    verifiedAt: z.string().datetime(), invoiceIdHex: hash,
    txHashes: z.object({ payment: hash, pause: hash, unpause: hash }).strict(),
  }).strict().optional(),
}).strict();

export async function readDeployment() {
  return publicDeployment.parse(JSON.parse(await readFile(deploymentFile, 'utf8')));
}

export async function writeDeployment(data: z.input<typeof publicDeployment>) {
  const json = `${JSON.stringify(publicDeployment.parse(data), null, 2)}\n`;
  if (!data.demo) {
    await writeFile(deploymentFile, json, { flag: 'wx' });
    return;
  }
  const temp = new URL(`../deployment.${randomUUID()}.json`, import.meta.url);
  await writeFile(temp, json, { flag: 'wx' });
  await rename(temp, deploymentFile);
}
