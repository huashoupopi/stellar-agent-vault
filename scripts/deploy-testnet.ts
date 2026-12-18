import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { Keypair, Networks, StrKey, rpc } from '@stellar/stellar-sdk';
import { z } from 'zod';
import { AgentVaultClient } from '../packages/x402-stellar/src/vault-client.js';
import { explorerContractUrl } from '../packages/x402-stellar/src/types.js';
import { envFile, NATIVE_TOKEN, TESTNET_RPC } from '../packages/x402-stellar/src/testnet.js';
import { deploymentFile, writeDeployment } from './deployment.js';

const wasm = fileURLToPath(new URL('../target/wasm32v1-none/release/agent_vault.wasm', import.meta.url));
const run = promisify(execFile);

async function fund(server: rpc.Server, address: string) {
  const url = new URL('https://friendbot.stellar.org/');
  url.searchParams.set('addr', address);
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: 'error' });
  await res.body?.cancel();
  if (!res.ok) throw new Error('Friendbot funding failed');
  // Friendbot and the RPC node do not necessarily observe the same ledger yet.
  for (let attempt = 0; attempt < 12; attempt++) {
    try { await server.getAccount(address); return; } catch { await delay(1000); }
  }
  throw new Error('Funded account not visible on Testnet');
}

let stage = 'preflight';
async function deploy() {
  if (existsSync(envFile) || existsSync(deploymentFile)) {
    console.error('Refusing to overwrite .env or deployment.json. Preserve the current deployment first.');
    process.exitCode = 1;
    return;
  }
  await access(wasm);
  await run('stellar', ['--version']);
  const owner = Keypair.random();
  const agent = Keypair.random();
  const merchant = Keypair.random();
  const server = new rpc.Server(TESTNET_RPC, { timeout: 15_000 });
  if ((await server.getNetwork()).passphrase !== Networks.TESTNET) throw new Error('Not Testnet');
  for (const [role, key] of Object.entries({ owner, agent, merchant })) {
    stage = `Friendbot funding (${role})`;
    await fund(server, key.publicKey());
    console.log(`Funded ${role}: ${key.publicKey()}`);
  }

  stage = 'Stellar CLI deployment';
  // The CLI reads its signing key from STELLAR_ACCOUNT, never from argv or a saved identity.
  const { stdout } = await run('stellar', [
    'contract', 'deploy', '--quiet', '--no-cache', '--optimize=false', '--wasm', wasm,
    '--rpc-url', TESTNET_RPC, '--network-passphrase', Networks.TESTNET,
    '--', '--owner', owner.publicKey(), '--token', NATIVE_TOKEN,
  ], {
    timeout: 180_000, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, STELLAR_ACCOUNT: owner.secret() },
  });
  const vaultContractId = z.string().refine((id) => StrKey.isValidContract(id)).parse(stdout.trim());
  console.log(`Vault: ${explorerContractUrl(vaultContractId)}`);
  stage = 'saving local signing keys';
  await writeFile(envFile, [
    `STELLAR_RPC_URL=${TESTNET_RPC}`, `STELLAR_NETWORK_PASSPHRASE="${Networks.TESTNET}"`,
    `VAULT_CONTRACT_ID=${vaultContractId}`, `VAULT_TOKEN_ID=${NATIVE_TOKEN}`,
    `OWNER_SECRET=${owner.secret()}`, `AGENT_SECRET=${agent.secret()}`,
    `MERCHANT_PUBLIC=${merchant.publicKey()}`, 'PORT=4020', '',
  ].join('\n'), { mode: 0o600, flag: 'wx' });

  const vault = new AgentVaultClient({ vaultContractId, rpcUrl: TESTNET_RPC });
  stage = 'deposit';
  const deposit = await vault.deposit(owner, 1_000_000_000n);
  console.log(`Deposited 100 XLM: ${deposit.explorerUrl}`);
  stage = 'agent registration';
  const expiresAtLedger = (await vault.getLatestLedger()) + 120_000;
  const registration = await vault.registerAgent(owner, {
    agent: agent.publicKey(), maxPerTxStroops: 50_000_000n, windowLimitStroops: 120_000_000n,
    windowLedgers: 720, expiresAtLedger, allowedRecipients: [merchant.publicKey()],
  });
  console.log(`Registered agent: ${registration.explorerUrl}`);
  stage = 'public deployment record';
  await writeDeployment({
    network: 'testnet', rpcUrl: TESTNET_RPC, vaultContractId, tokenContractId: NATIVE_TOKEN,
    owner: owner.publicKey(), agent: agent.publicKey(), merchant: merchant.publicKey(),
    deployedAt: new Date().toISOString(), expiresAtLedger,
    txHashes: { deposit: deposit.txHash, registerAgent: registration.txHash },
  });
  console.log('Saved private .env and public deployment.json. Run npm run demo:testnet.');
}

deploy().catch(() => {
  console.error(`Testnet deployment failed at ${stage}. Check the WASM, CLI, RPC and local files before retrying.`);
  process.exitCode = 1;
});
