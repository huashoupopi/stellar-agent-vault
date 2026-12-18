# AgentVault

**On-chain spending-policy smart vault and x402 payment gateway for autonomous AI agents on Stellar (Soroban Protocol 30).**

Autonomous agents calling paid APIs or MCP tools should never hold raw treasury keys. AgentVault holds SEP-41 tokens (including native XLM SAC) inside a Soroban smart contract and grants each agent a scoped session key enforced strictly on-chain: per-transaction cap, rolling ledger-window budget, recipient allowlist, ledger expiry, invoice replay protection, and an instant owner kill-switch.

![AgentVault live Stellar Testnet console](docs/console-preview.png)

## Live Stellar Testnet Deployment

All transactions below are live and verifiable on Stellar Testnet (`https://soroban-testnet.stellar.org`):

| Component | Identifier / Proof | Explorer |
| --- | --- | --- |
| **AgentVault Contract** | `CATQWOA3A3OHBJN2HVOQFILYV2GCH44FQ7QGTIT6D5XYTNLS2EGGLSFY` | [Inspect contract](https://stellar.expert/explorer/testnet/contract/CATQWOA3A3OHBJN2HVOQFILYV2GCH44FQ7QGTIT6D5XYTNLS2EGGLSFY) |
| **Native XLM SAC** | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` | [Inspect token](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC) |
| **Vault Owner** | `GBGV7WTD7HUJOWW7JBD27LHR7YUAKK5DBPNFO64M7ZYML6WXOWOZCJI4` | [Inspect owner](https://stellar.expert/explorer/testnet/account/GBGV7WTD7HUJOWW7JBD27LHR7YUAKK5DBPNFO64M7ZYML6WXOWOZCJI4) |
| **Scoped Agent** | `GB2F7EIXZKN6FNBVKTL2C4AHNE2DMJ5NHJZ5JAISRHIT4QM2WMA7DYWG` | [Inspect agent](https://stellar.expert/explorer/testnet/account/GB2F7EIXZKN6FNBVKTL2C4AHNE2DMJ5NHJZ5JAISRHIT4QM2WMA7DYWG) |
| **Merchant Recipient** | `GDRHKLCAGKYZD6URRJHUI2LKHR5IFYXCXFMBP2T5PMRYTO7US6SEFU7I` | [Inspect merchant](https://stellar.expert/explorer/testnet/account/GDRHKLCAGKYZD6URRJHUI2LKHR5IFYXCXFMBP2T5PMRYTO7US6SEFU7I) |

### Verified Testnet Transaction Log

| Action | Ledger | Transaction Hash | Notes |
| --- | --- | --- | --- |
| Deposit 100 XLM | `#6313301` | [`321a8b65...93cf23`](https://stellar.expert/explorer/testnet/tx/321a8b65fef69ef1cced88e20b0b2f5f4c9c7e21b45260984241a6c4f693cf23) | Funded vault via SEP-41 `transfer` |
| Register scoped agent | `#6313302` | [`f97a8ee3...a8fa2c`](https://stellar.expert/explorer/testnet/tx/f97a8ee33b80be9a541050890ea93bafead73726dbd58fe0dfc2bbd9eba8fa2c) | 5 XLM/tx, 12 XLM / 720-ledger window, 1 pinned merchant, expires `L#6433301` |
| x402 payment #1 (`0.2 XLM`) | `#6313304` | [`b1853c8c...6229f6`](https://stellar.expert/explorer/testnet/tx/b1853c8c5e71162388c861e95128a224949d9f2ae0a9488ae129e8eece6229f6) | Invoice `3f62266be477036b4b383e8eadc882769068e37c4d54fa50b8556168214d71cf` |
| Owner kill-switch (`pause`) | `#6313305` | [`1c32e505...51f198`](https://stellar.expert/explorer/testnet/tx/1c32e505b8b0742bc1edc502564e8369ac95644cbbe4dbda5a32ec8c3251f198) | Subsequent agent spend blocked with `VaultPaused (#1)` |
| Owner resume (`unpause`) | `#6313306` | [`d0cb2abb...0f0cae`](https://stellar.expert/explorer/testnet/tx/d0cb2abb165b58cf85cc8172b3012a8374e6888eedcbaab300c452c2250f0cae) | Re-enabled scoped agent policy |
| x402 payment #2 (`0.2 XLM`) | `#6313377` | [`df4dc6b9...9b5313`](https://stellar.expert/explorer/testnet/tx/df4dc6b93f3ef828e6cb78060a6432f30cb55bc75d3fd8b41956f5a4df9b5313) | Triggered live from web console; invoice `9a09263c8bbad0f14c0c050f9ff07eaa991fc41f694751afaf7fe6fecb6e9327` |

Live on-chain simulations also verified rejection of:
- Prompt-injection overspend (`10 XLM > 5 XLM cap`) -> `ExceedsPerTxLimit (#8)`
- Duplicate invoice replay (`3f62266b...` and `9a09263c...`) -> `DuplicateInvoice (#10)`
- Spend while paused -> `VaultPaused (#1)`

Public deployment coordinates are committed in [`deployment.json`](deployment.json) (all private keys stay strictly in gitignored `.env`).

## Architecture

```text
+---------------------------+          1. GET /api/x402/market-quote           +------------------------------+
|  AI Agent / MCP Client    | -----------------------------------------------> |  x402 Merchant HTTP Gateway  |
|  (scoped agent key only)  | <----------------------------------------------- |  (packages/x402-stellar)     |
|                           |   2. HTTP 402 + X-Payment-Required (challenge)   |                              |
|  fetchWithAgentVault()    |                                                  |  4. get_receipt(invoice_id)  |
|  or stdio MCP server      |   5. Retry w/ X-Payment-Tx + X-Payment-Invoice   |     + tx hash verification   |
|                           | -----------------------------------------------> |  6. HTTP 200 + payload       |
+-------------+-------------+                                                  +--------------+---------------+
              |                                                                               |
              | 3. spend(agent, invoice_id, recipient, amount, resource_hash)                 | read-only RPC
              v                                                                               v
+-------------------------------------------------------------------------------------------------------------+
|                         Soroban Smart Contract: AgentVault (Protocol 30 WASM, 12.5 KB)                      |
|  __constructor(owner, token) | deposit | withdraw | set_paused | register_agent | revoke_agent | spend      |
|  Enforces: pause gate, per-tx cap, rolling ledger-window cap, allowlist (<=16), expiry, persistent receipt  |
+-----------------------------------------------------------------------------+-------------------------------+
                                                                              | SEP-41 token::Client::transfer
                                                                              v
                                                        +-------------------------------------------+
                                                        |  Native XLM SAC / Any SEP-41 Asset        |
                                                        +-------------------------------------------+
```

### Why Soroban + x402

1. **Key isolation by design**: The agent runtime and MCP process (`loadAgentConfig`) only ever receive the scoped `AGENT_SECRET` — never `OWNER_SECRET`. Even full prompt-injection compromise cannot drain the vault, bypass the rolling window, or pay an unapproved address.
2. **Request-bound, tamper-proof receipts**: Every HTTP 402 challenge binds `SHA-256(method || path || body)` into `resource_hash` and issues a random 32-byte `invoice_id`. `AgentVault.spend()` writes a persistent `SpendReceipt` keyed by `invoice_id` before transferring funds (CEI pattern). Merchants verify both the settled transaction hash and on-chain `get_receipt(invoice_id)` so retries cannot double-spend and proofs cannot be swapped across payloads.
3. **Zero-custody instant kill-switch**: The owner can call `set_paused(true)` in a single ledger (~5 seconds) to freeze all agent spending while retaining full `withdraw()` authority.

## On-Chain Guardrails (`VaultError`)

Every security invariant is checked inside `contracts/agent-vault/src/lib.rs` and surfaced as a typed `#[contracterror]` code (`contracts/agent-vault/src/errors.rs`):

| Code | Variant | Enforced Rule |
| --- | --- | --- |
| `#1` | `VaultPaused` | Owner kill-switch is active; all `spend()` calls revert |
| `#2` | `InvalidAmount` | Amount must be strictly positive (`> 0`) |
| `#3` | `InvalidPolicy` | Rejects malformed caps, zero window duration, or `max_per_tx > window_limit` |
| `#4` | `InvalidRecipient` | Rejects self-payment to vault or token contract address |
| `#5` | `AgentUnauthorized` | Caller is unregistered or revoked |
| `#6` | `PolicyExpired` | Current ledger sequence has passed `expires_at_ledger` |
| `#7` | `RecipientNotAllowed` | Recipient is not in the agent's pinned allowlist (when non-empty) |
| `#8` | `ExceedsPerTxLimit` | Single payment exceeds `max_per_tx` |
| `#9` | `ExceedsWindowLimit` | Cumulative spend in active rolling ledger window exceeds `window_limit` |
| `#10` | `DuplicateInvoice` | `SpendReceipt` already exists in persistent storage for `invoice_id` |
| `#11` | `InsufficientVaultBalance` | Vault token balance is below requested amount |
| `#12` | `ArithmeticOverflow` | Checked arithmetic overflow guard on counters and totals |
| `#13` | `TooManyRecipients` | Allowlist capped at 16 addresses to bound Soroban storage/footprint cost |

## Workspace Layout

```text
stellar-agent-vault/
├── contracts/agent-vault/       # Soroban Rust smart contract (Protocol 30, 21 unit tests)
│   └── src/{lib,types,errors,storage,events,test}.rs
├── packages/x402-stellar/       # TypeScript SDK, x402 merchant gateway, agent client & MCP server (14 tests)
│   └── src/{vault-client,x402,agent-client,merchant-server,cli-server,mcp-server,testnet,errors,types}.ts
├── apps/web/                    # Live Stellar Testnet policy console & receipt verifier (React + Vite)
├── scripts/                     # Testnet deployment (Friendbot + deploy + deposit) & E2E proof scripts
├── deployment.json              # Public live Testnet contract IDs & verified tx hashes (no secrets)
└── docs/console-preview.png     # Live Testnet console screenshot
```

## How to run

### What is live vs. demo scope
- **Live on Stellar Testnet**: All Soroban contract policy checks (`VaultError #1`–`#13`), SEP-41 XLM transfers, persistent `SpendReceipt` storage, owner kill-switch (`set_paused`), x402 HTTP 402 → 200 settlement verification, MCP stdio tool execution, and real-time console RPC state/events.
- **Demo fixture scope**: The sample merchant route `GET /api/x402/market-quote` returns a fixed sample `XLM/USD` quote payload (`0.1250`) rather than a live exchange market feed, so judges can test paid API unlocking end-to-end without configuring third-party exchange keys.

### 1. Run all local unit tests & strict checks (no Testnet keys required)

```bash
npm install
npm test          # Runs 21 Soroban contract tests + 14 x402/MCP SDK tests
npm run typecheck # Strict TypeScript checks (zero `any`, zero `as` casts)
npm run build     # Builds SDK and production web bundle
npm run build:contract # Builds optimized Soroban WASM (~12.5 KB)
```

### 2. Inspect the live Testnet contract directly via `stellar-cli`

```bash
# Query vault state (balance, pause state, total spend)
stellar contract invoke \
  --id CATQWOA3A3OHBJN2HVOQFILYV2GCH44FQ7QGTIT6D5XYTNLS2EGGLSFY \
  --network testnet \
  --source-account GBGV7WTD7HUJOWW7JBD27LHR7YUAKK5DBPNFO64M7ZYML6WXOWOZCJI4 \
  -- vault_info

# Verify an immutable on-chain x402 SpendReceipt
stellar contract invoke \
  --id CATQWOA3A3OHBJN2HVOQFILYV2GCH44FQ7QGTIT6D5XYTNLS2EGGLSFY \
  --network testnet \
  --source-account GBGV7WTD7HUJOWW7JBD27LHR7YUAKK5DBPNFO64M7ZYML6WXOWOZCJI4 \
  -- get_receipt \
  --invoice_id 3f62266be477036b4b383e8eadc882769068e37c4d54fa50b8556168214d71cf
```

### 3. Deploy your own Testnet instance and run the live E2E proof

```bash
npm run deploy:testnet  # Funds fresh owner/agent/merchant via Friendbot, deploys WASM, deposits 100 XLM, registers scoped policy
npm run demo:testnet    # Executes live x402 HTTP 402->200 flow + verifies ExceedsPerTxLimit, DuplicateInvoice, and VaultPaused on-chain
```

### 4. Launch the live Testnet engineering console

Requires a local `.env` generated by `npm run deploy:testnet` (or copied from `.env.example`):

```bash
# Terminal 1: local x402 merchant gateway & Testnet console backend (127.0.0.1:4020)
npm run server

# Terminal 2: live console UI (http://127.0.0.1:5173)
npm run dev:web
```

Console endpoints enforce localhost-only peers, `Host`, and `Origin` checks, and refuse console write triggers on `mainnet`.

### 5. Connect an AI agent via MCP (stdio JSON-RPC 2.0)

Start `npm run server`, then launch `npm run --silent mcp` (uses `--silent` so npm banners stay off JSON-RPC stdout; only needs `AGENT_SECRET` — never reads `OWNER_SECRET`). Exposed tools:

- `agent_vault_status`: reads live vault info and scoped agent policy (`remainingWindowBudgetStroops`, `maxPerTxStroops`, `expiresAtLedger`, `allowedRecipients`).
- `x402_paid_request`: automatically negotiates HTTP 402 challenges for `market-quote` (`0.2 XLM`) or `compute` (`POST`, custom task & price), pays via `AgentVault.spend()`, and returns structured `blocked-by-vault` diagnostics when a contract guardrail rejects the request.

## License

MIT
