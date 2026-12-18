import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fetchWithAgentVault, type AgentFetchResult } from '../packages/x402-stellar/src/agent-client.js';
import { createMerchantServer, merchantUrl, QUOTE_PATH, COMPUTE_PATH, QUOTE_PRICE } from '../packages/x402-stellar/src/merchant-server.js';
import { loadMerchantConfig } from '../packages/x402-stellar/src/testnet.js';
import { explorerContractUrl } from '../packages/x402-stellar/src/types.js';
import { readDeployment, writeDeployment } from './deployment.js';

let stage = 'matching .env to deployment.json';
function expectBlock(result: AgentFetchResult, code: 1 | 8) {
  assert.equal(result.kind, 'blocked-by-vault');
  assert.equal(result.code, code);
  console.log(`Blocked by vault: ${result.variant} (#${result.code})`);
}

async function demo() {
  const config = loadMerchantConfig();
  const { vaultClient, agentSigner, ownerSigner, merchantPublic, tokenContractId } = config;
  const deployment = await readDeployment();
  assert.equal(deployment.vaultContractId, vaultClient.vaultContractId);
  assert.equal(deployment.owner, ownerSigner.publicKey());
  assert.equal(deployment.agent, agentSigner.publicKey());
  assert.equal(deployment.merchant, merchantPublic);
  console.log(`Testnet vault: ${explorerContractUrl(deployment.vaultContractId)}`);
  stage = 'initial state';
  const before = await vaultClient.getVaultInfo();
  assert.equal(before.paused, false, 'Vault is already paused');
  assert.equal(before.owner, deployment.owner);
  assert.equal(before.token, tokenContractId);
  const server = createMerchantServer(config);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = merchantUrl(server);
    const options = { vaultClient, agentSigner, recipient: merchantPublic, tokenContractId };
    const quote = () => fetchWithAgentVault(base + QUOTE_PATH, { ...options, maxAmountStroops: QUOTE_PRICE });
    stage = 'x402 purchase';
    const paid = await quote();
    assert.equal(paid.kind, 'fulfilled');
    assert.equal(paid.status, 200);
    assert.ok(paid.payment);
    const { txHash, explorerUrl, receipt } = paid.payment;
    assert.equal(receipt.amountStroops, String(QUOTE_PRICE));
    console.log(`Paid 0.2 XLM: ${explorerUrl}`);

    stage = 'overspend';
    expectBlock(await fetchWithAgentVault(base + COMPUTE_PATH, {
      ...options, method: 'POST', maxAmountStroops: 100_000_000n,
      body: JSON.stringify({ task: 'overspend', amountStroops: 100_000_000 }),
    }), 8);
    stage = 'invoice replay';
    const replay = await vaultClient.spend(agentSigner, {
      recipient: merchantPublic, amountStroops: BigInt(receipt.amountStroops),
      invoiceIdHex: receipt.invoiceIdHex, resourceHashHex: receipt.resourceHashHex,
    });
    assert.equal(replay.kind, 'rejected');
    assert.equal(replay.code, 10);
    console.log(`Blocked by vault: ${replay.variant} (#${replay.code})`);

    stage = 'owner pause';
    const pause = await vaultClient.setPaused(ownerSigner, true);
    console.log(`Paused: ${pause.explorerUrl}`);
    let unpause;
    try {
      stage = 'kill-switch rejection';
      expectBlock(await quote(), 1);
    } finally {
      const previous = stage;
      stage = 'owner unpause (check the vault before retrying)';
      unpause = await vaultClient.setPaused(ownerSigner, false);
      console.log(`Unpaused: ${unpause.explorerUrl}`);
      stage = previous;
    }

    stage = 'live state verification';
    const [vaultInfo, agentPolicy, stored] = await Promise.all([
      vaultClient.getVaultInfo(), vaultClient.getAgentPolicy(deployment.agent), vaultClient.getReceipt(receipt.invoiceIdHex),
    ]);
    assert.deepEqual(stored, receipt);
    assert.ok(agentPolicy?.active && !agentPolicy.isExpired);
    assert.equal(vaultInfo.paused, false);
    assert.equal(vaultInfo.spendCount, before.spendCount + 1);
    assert.equal(BigInt(vaultInfo.balanceStroops), BigInt(before.balanceStroops) - QUOTE_PRICE);
    assert.equal(BigInt(vaultInfo.totalSpentStroops), BigInt(before.totalSpentStroops) + QUOTE_PRICE);
    console.log(JSON.stringify({ vaultInfo, agentPolicy, receipt: stored }, null, 2));
    stage = 'saving public verification hashes';
    await writeDeployment({ ...deployment, demo: {
      verifiedAt: new Date().toISOString(), invoiceIdHex: receipt.invoiceIdHex,
      txHashes: { payment: txHash, pause: pause.txHash, unpause: unpause.txHash },
    } });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

demo().catch(() => {
  console.error(`Testnet demo failed at ${stage}.`);
  process.exitCode = 1;
});
