# AgentVault on Stellar Testnet

Run these commands from the repository root. The installed Stellar SDK requires Node 22.12 or newer.

```sh
npm run typecheck --workspace=@agent-vault/x402-stellar
npx tsc --noEmit -p scripts/tsconfig.json
npm run build:sdk
npm run test:sdk
```

The tests use loopback HTTP, an in-memory vault, and a local Stellar RPC fixture with real XDR and signatures. They do not fund accounts or submit transactions to Testnet.

## Live demo

After reviewing the code, build the WASM with `npm run build:contract` if needed. Run `npm run deploy:testnet` once. It requires the `stellar` CLI, funds three fresh accounts, deposits 100 Testnet XLM, and registers the agent for one merchant. The policy allows 5 XLM per payment and 12 XLM per 720 ledgers. It expires after 120,000 ledgers.

The deploy script refuses to overwrite `.env` or `deployment.json`. The private `.env` file holds the owner and agent keys. Only public addresses, metadata and hashes go into `deployment.json`. If setup stops after it saves `.env`, preserve that file and inspect the vault before retrying.

`npm run demo:testnet` starts its own temporary merchant, pays 0.2 XLM, checks the overspend, replay and pause rejections, then verifies the receipt and balance. A contract error during RPC simulation stops the transaction before submission. Only confirmed transactions have explorer links.

## Local console and MCP

Run `npm run server` to listen on `127.0.0.1:4020` (or `PORT` in `.env`). Keep this demo local: the console can spend Testnet funds and toggle the owner pause switch. The server accepts local browser origins, JSON POST requests and bodies up to 64 KiB.

| Route | Request or response |
| --- | --- |
| `GET /api/console/state` | `{ deployment, vaultInfo, agentPolicy, recentEvents }` |
| `GET /api/console/receipt/:invoiceIdHex` | `{ receipt }`, or HTTP 404 if absent |
| `POST /api/console/scenario` | `{ "kind": "x402-pay" }`, `{ "kind": "overspend-attack" }`, `{ "kind": "replay-invoice" }` (optional `invoiceIdHex`), or `{ "kind": "toggle-pause", "paused": true }` |
| `GET /api/x402/market-quote` | 0.2 XLM for a sample XLM/USD quote, not a live market feed |
| `POST /api/x402/compute` | `{ "task": "abc" }` returns a SHA-256 digest for 0.5 XLM. Set `amountStroops` to `100000000` for the overspend case. |

Scenario responses use `kind: "fulfilled"` with `payment` and `data`, `"blocked-by-vault"` with `code` and `variant`, or `"pause-toggled"` with `paused` and `txHash`. Amounts in responses are decimal strings in stroops. One XLM is 10,000,000 stroops.

For stdio MCP, use `npm run --silent mcp` in a separate process so npm banners stay off stdout. `agent_vault_status` accepts `{}`. `x402_paid_request` accepts `{ "resource": "market-quote" }` or `{ "resource": "compute", "task": "abc" }` with an optional `amountStroops`. The tool contacts only the configured local merchant, not arbitrary URLs.

## Payment protocol

`fetchWithAgentVault(url, { vaultClient, agentSigner, recipient, tokenContractId, maxAmountStroops })` signs with the agent only. Pin the merchant, token and price when calling a remote service. Pass `method: 'POST'` and the exact serialized JSON string in `body` for compute.

The merchant issues a base64url JSON challenge in `X-Payment-Required` on HTTP 402. The resource hash covers the uppercase method, a newline, the request path, another newline and the exact body bytes. The client retries once with `X-Payment-Tx` and `X-Payment-Invoice`. The merchant matches the successful transaction's envelope to this vault's `spend` invocation, then checks the stored receipt. Outstanding invoices are single-use, expire in 180 seconds, and do not survive a server restart. Receipts remain on-chain. If a paid request loses its HTTP response, check the invoice before making a new purchase.
