import { once } from 'node:events';
import { createMerchantServer, merchantUrl } from './merchant-server.js';
import { loadMerchantConfig } from './testnet.js';

try {
  const config = loadMerchantConfig();
  const server = createMerchantServer(config);
  server.listen(config.port, '127.0.0.1');
  await once(server, 'listening');
  console.log(`AgentVault Testnet merchant: ${merchantUrl(server)}`);
  process.once('SIGINT', () => server.close());
  process.once('SIGTERM', () => server.close());
} catch {
  console.error('Cannot start the Testnet merchant. Check .env and the local port.');
  process.exitCode = 1;
}
