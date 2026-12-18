import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  fetchConsoleState,
  fetchReceipt,
  formatXlm,
  runConsoleScenario,
  shortKey,
  type ConsoleState,
  type ScenarioInput,
  type ScenarioResponse,
  type SpendReceipt,
} from './api';

type TranscriptEntry =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running'; readonly label: string }
  | { readonly kind: 'result'; readonly label: string; readonly payload: ScenarioResponse }
  | { readonly kind: 'error'; readonly label: string; readonly message: string };

export function App() {
  const [state, setState] = useState<ConsoleState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [transcript, setTranscript] = useState<TranscriptEntry>({ kind: 'idle' });
  const [invoiceInput, setInvoiceInput] = useState('');
  const [receiptState, setReceiptState] = useState<
    | { readonly kind: 'idle' }
    | { readonly kind: 'loading' }
    | { readonly kind: 'found'; readonly receipt: SpendReceipt }
    | { readonly kind: 'error'; readonly message: string }
  >({ kind: 'idle' });
  const [copiedRole, setCopiedRole] = useState<string | null>(null);

  const loadState = useCallback(async () => {
    setRefreshing(true);
    try {
      const next = await fetchConsoleState();
      setState(next);
      setLoadError(null);
    } catch (err) {
      setLoadError(
        err instanceof Error
          ? `${err.message}. Start the local console server with "npm run server".`
          : 'Could not reach the local console server. Start it with "npm run server".',
      );
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const executeScenario = async (label: string, input: ScenarioInput) => {
    setTranscript({ kind: 'running', label });
    try {
      const payload = await runConsoleScenario(input);
      setTranscript({ kind: 'result', label, payload });
      if (payload.kind === 'fulfilled' && payload.payment) {
        setInvoiceInput(payload.payment.receipt.invoiceIdHex);
        setReceiptState({ kind: 'found', receipt: payload.payment.receipt });
      }
      await loadState();
    } catch (err) {
      setTranscript({
        kind: 'error',
        label,
        message: err instanceof Error ? err.message : 'Scenario execution failed',
      });
    }
  };

  const lookupReceipt = async (invoiceIdHex: string) => {
    const trimmed = invoiceIdHex.trim();
    if (!trimmed) return;
    setInvoiceInput(trimmed);
    setReceiptState({ kind: 'loading' });
    try {
      const receipt = await fetchReceipt(trimmed);
      setReceiptState({ kind: 'found', receipt });
    } catch (err) {
      setReceiptState({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Receipt lookup failed',
      });
    }
  };

  const handleReceiptSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void lookupReceipt(invoiceInput);
  };

  const copyAddress = async (role: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedRole(role);
      setTimeout(() => setCopiedRole((prev) => (prev === role ? null : prev)), 1400);
    } catch {
      // Clipboard API unavailable in non-secure context.
    }
  };

  const busy = transcript.kind === 'running';
  const vault = state?.vaultInfo;
  const policy = state?.agentPolicy;
  const deployment = state?.deployment;

  const windowLimitNum = policy ? Number(BigInt(policy.windowLimitStroops)) : 0;
  const windowUsedNum = policy ? Number(BigInt(policy.effectiveWindowSpentStroops)) : 0;
  const windowRatio =
    windowLimitNum > 0 ? Math.min(1, Math.max(0, windowUsedNum / windowLimitNum)) : 0;
  const remainingLedgers =
    policy && vault && policy.expiresAtLedger > 0
      ? Math.max(0, policy.expiresAtLedger - vault.latestLedger)
      : null;

  return (
    <div className="shell">
      <header className="masthead">
        <div className="brand-group">
          <h1 className="brand-title">AgentVault</h1>
          <span className="brand-sub">
            Soroban on-chain spending policy &amp; x402 payment verifier
          </span>
        </div>

        <div className="masthead-meta">
          <span className="net-pill mono">
            <span className={`dot${vault?.paused ? ' dot-paused' : ''}`} aria-hidden="true" />
            {deployment ? `Stellar ${deployment.network}` : 'Stellar testnet'}
            {vault ? ` · L#${vault.latestLedger}` : ''}
          </span>
          {deployment && (
            <a
              className="contract-link mono"
              href={deployment.explorerUrl}
              target="_blank"
              rel="noreferrer"
              title={deployment.vaultContractId}
            >
              Contract {shortKey(deployment.vaultContractId, 6, 5)}
            </a>
          )}
          <button
            type="button"
            className="btn"
            onClick={() => void loadState()}
            disabled={refreshing}
          >
            {refreshing ? 'Syncing...' : 'Refresh chain'}
          </button>
        </div>
      </header>

      {loadError && (
        <div className="error-banner" role="alert">
          {loadError}
        </div>
      )}

      <main className="workspace">
        <section className="ledger-column" aria-label="Vault ledger and on-chain audit">
          <div className="panel">
            <div className="section-head">
              <div>
                <h2 className="section-title">Vault &amp; scoped agent policy</h2>
                <p className="section-note">
                  Live Soroban state queried directly from Testnet RPC without private keys.
                </p>
              </div>
              {vault && (
                <span className={`badge ${vault.paused ? 'badge-danger' : 'badge-ok'}`}>
                  {vault.paused ? 'Kill-switch paused' : 'Policy active'}
                </span>
              )}
            </div>

            <div className="metrics-strip">
              <div className="metric-cell">
                <div className="metric-label">Vault balance</div>
                <div className="metric-value mono">
                  {vault ? formatXlm(vault.balanceStroops) : '—'}
                  <span className="metric-unit">XLM</span>
                </div>
                <div className="metric-sub mono">
                  {vault ? `${vault.balanceStroops} stroops` : 'Awaiting RPC'}
                </div>
              </div>

              <div className="metric-cell">
                <div className="metric-label">Lifetime agent spend</div>
                <div className="metric-value mono">
                  {vault ? formatXlm(vault.totalSpentStroops) : '—'}
                  <span className="metric-unit">XLM</span>
                </div>
                <div className="metric-sub mono">
                  {vault ? `${vault.spendCount} settled tx` : '—'}
                </div>
              </div>

              <div className="metric-cell">
                <div className="metric-label">Per-tx cap</div>
                <div className="metric-value mono">
                  {policy ? formatXlm(policy.maxPerTxStroops) : '—'}
                  <span className="metric-unit">XLM</span>
                </div>
                <div className="metric-sub">Enforced in contract spend()</div>
              </div>
            </div>

            {policy && (
              <>
                <div className="policy-grid">
                  <div className="kv-row">
                    <span className="kv-key">Session status</span>
                    <span className="kv-val">
                      {!policy.active
                        ? 'Revoked'
                        : policy.isExpired
                          ? 'Expired'
                          : 'Active session key'}
                    </span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-key">Window duration</span>
                    <span className="kv-val mono">{policy.windowLedgers} ledgers</span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-key">Expiry horizon</span>
                    <span className="kv-val mono">
                      {remainingLedgers !== null
                        ? `L#${policy.expiresAtLedger} (+${remainingLedgers})`
                        : 'No expiry'}
                    </span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-key">Allowed recipients</span>
                    <span className="kv-val mono">
                      {policy.allowedRecipients.length > 0
                        ? `${policy.allowedRecipients.length} pinned`
                        : 'Open'}
                    </span>
                  </div>
                </div>

                <div className="meter-wrap">
                  <div className="meter-head">
                    <span>Rolling window budget usage</span>
                    <span className="mono">
                      {formatXlm(policy.effectiveWindowSpentStroops)} /{' '}
                      {formatXlm(policy.windowLimitStroops)} XLM ({formatXlm(policy.remainingWindowBudgetStroops)} left)
                    </span>
                  </div>
                  <div className="meter-track" role="progressbar" aria-valuenow={Math.round(windowRatio * 100)} aria-valuemin={0} aria-valuemax={100}>
                    <div
                      className="meter-fill"
                      style={{ transform: `scaleX(${Math.max(windowRatio, 0.015)})` }}
                    />
                  </div>
                </div>
              </>
            )}
          </div>

          <div className="panel">
            <div className="section-head">
              <div>
                <h2 className="section-title">On-chain receipt verifier</h2>
                <p className="section-note">
                  Calls read-only get_receipt(invoice_id) to prove tamper-proof x402 settlement.
                </p>
              </div>
            </div>

            <form className="verifier-form" onSubmit={handleReceiptSubmit}>
              <input
                className="text-input"
                type="text"
                placeholder="Enter 64-char hex invoiceId..."
                value={invoiceInput}
                onChange={(e) => setInvoiceInput(e.target.value)}
                aria-label="Invoice ID hex"
              />
              <button
                type="submit"
                className="btn"
                disabled={receiptState.kind === 'loading' || invoiceInput.trim().length === 0}
              >
                {receiptState.kind === 'loading' ? 'Checking...' : 'Verify on-chain'}
              </button>
            </form>

            {receiptState.kind === 'found' && (
              <div className="receipt-box mono">
                <div>
                  <strong>Verified persistent receipt</strong> at ledger #{receiptState.receipt.ledger}
                </div>
                <div>Amount: {formatXlm(receiptState.receipt.amountStroops)} XLM ({receiptState.receipt.amountStroops} stroops)</div>
                <div>Agent: {receiptState.receipt.agent}</div>
                <div>Recipient: {receiptState.receipt.recipient}</div>
                <div>Resource SHA-256: {receiptState.receipt.resourceHashHex}</div>
              </div>
            )}

            {receiptState.kind === 'error' && (
              <div className="receipt-box" style={{ color: 'var(--accent-vermilion)' }}>
                {receiptState.message}
              </div>
            )}
          </div>

          <div className="panel">
            <div className="section-head">
              <div>
                <h2 className="section-title">Recent on-chain events</h2>
                <p className="section-note">
                  Verified Stellar Testnet transactions emitted by this AgentVault instance.
                </p>
              </div>
              <span className="section-note mono">
                {state ? `${state.recentEvents.length} recorded` : '0 recorded'}
              </span>
            </div>

            <div className="table-scroll">
              <table className="audit-table">
                <thead>
                  <tr>
                    <th>Ledger</th>
                    <th>Event</th>
                    <th>Invoice ID</th>
                    <th>Testnet tx</th>
                  </tr>
                </thead>
                <tbody>
                  {state && state.recentEvents.length > 0 ? (
                    state.recentEvents.map((ev) => (
                      <tr key={`${ev.txHash}-${ev.kind}`}>
                        <td className="mono">#{ev.ledger}</td>
                        <td>
                          <span
                            className={`badge ${
                              ev.kind === 'spend'
                                ? 'badge-ok'
                                : ev.kind === 'pause_changed'
                                  ? 'badge-warn'
                                  : 'badge-ok'
                            }`}
                          >
                            {ev.kind}
                          </span>
                        </td>
                        <td>
                          {ev.invoiceIdHex ? (
                            <button
                              type="button"
                              className="invoice-btn"
                              onClick={() => void lookupReceipt(ev.invoiceIdHex ?? '')}
                              title="Inspect persistent on-chain receipt"
                            >
                              {shortKey(ev.invoiceIdHex, 8, 6)}
                            </button>
                          ) : (
                            <span className="section-note">—</span>
                          )}
                        </td>
                        <td className="mono">
                          <a
                            className="tx-link"
                            href={ev.explorerUrl}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {shortKey(ev.txHash, 8, 6)}
                          </a>
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={4} className="section-note">
                        No recent events in current RPC window. Run a live x402 payment on the right.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <aside className="rail-column" aria-label="Live Testnet Guardrail Lab">
          <div className="section-head" style={{ marginBottom: 0 }}>
            <div>
              <h2 className="section-title">Live Testnet guardrail lab</h2>
              <p className="section-note">
                Executes real Soroban transactions signed server-side; keys never reach the browser.
              </p>
            </div>
          </div>

          <div className="action-list">
            <div className="action-card">
              <div className="action-header">
                <h3 className="action-name">x402 paid API request</h3>
                <span className="action-tag mono">0.2 XLM</span>
              </div>
              <p className="action-desc">
                Calls /api/x402/market-quote, receives HTTP 402, pays via AgentVault.spend() using
                only the scoped agent key, verifies the on-chain receipt, and unlocks HTTP 200.
              </p>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || !state}
                onClick={() => void executeScenario('x402 paid request (0.2 XLM)', { kind: 'x402-pay' })}
              >
                Execute live x402 payment
              </button>
            </div>

            <div className="action-card">
              <div className="action-header">
                <h3 className="action-name">Prompt-injection overspend</h3>
                <span className="action-tag mono">10 XLM &gt; 5 XLM cap</span>
              </div>
              <p className="action-desc">
                Simulates a compromised agent attempting a 10 XLM payout. Rejected on-chain with
                ExceedsPerTxLimit (#8) before funds move.
              </p>
              <button
                type="button"
                className="btn"
                disabled={busy || !state}
                onClick={() =>
                  void executeScenario('Overspend attack (10 XLM)', { kind: 'overspend-attack' })
                }
              >
                Test per-tx cap block
              </button>
            </div>

            <div className="action-card">
              <div className="action-header">
                <h3 className="action-name">Duplicate invoice replay</h3>
                <span className="action-tag mono">Idempotency check</span>
              </div>
              <p className="action-desc">
                Re-submits an already-settled invoice ID to spend(). Rejected on-chain with
                DuplicateInvoice (#10) to prevent retry double-spend.
              </p>
              <button
                type="button"
                className="btn"
                disabled={busy || !state}
                onClick={() =>
                  void executeScenario('Invoice replay protection', {
                    kind: 'replay-invoice',
                    ...(invoiceInput.trim().length === 64
                      ? { invoiceIdHex: invoiceInput.trim().toLowerCase() }
                      : {}),
                  })
                }
              >
                Test replay protection
              </button>
            </div>

            <div className="action-card">
              <div className="action-header">
                <h3 className="action-name">Owner kill-switch</h3>
                <span className="action-tag mono">set_paused()</span>
              </div>
              <p className="action-desc">
                Owner immediately halts all agent spending on-chain while retaining full withdrawal
                authority.
              </p>
              <button
                type="button"
                className={`btn ${vault?.paused ? 'btn-emerald' : 'btn-danger'}`}
                disabled={busy || !vault}
                onClick={() =>
                  void executeScenario(
                    vault?.paused ? 'Owner unpause vault' : 'Owner pause vault',
                    { kind: 'toggle-pause', paused: !(vault?.paused ?? false) },
                  )
                }
              >
                {vault?.paused ? 'Resume agent spending' : 'Pause vault immediately'}
              </button>
            </div>
          </div>

          <div className="transcript" aria-live="polite">
            <div className="transcript-head">
              <span>Execution transcript</span>
              <span className="mono">
                {transcript.kind === 'running'
                  ? 'Settling on Testnet...'
                  : transcript.kind === 'result'
                    ? transcript.payload.kind
                    : transcript.kind}
              </span>
            </div>

            {transcript.kind === 'idle' && (
              <pre>Select a guardrail scenario above to inspect live Soroban Testnet execution.</pre>
            )}

            {transcript.kind === 'running' && (
              <pre>{`Running: ${transcript.label}\nWaiting for Soroban Testnet ledger confirmation...`}</pre>
            )}

            {transcript.kind === 'error' && (
              <pre>{`[${transcript.label}] Error: ${transcript.message}`}</pre>
            )}

            {transcript.kind === 'result' && (
              <div>
                <div className="transcript-summary">
                  {transcript.payload.kind === 'fulfilled' && transcript.payload.payment
                    ? `HTTP ${transcript.payload.status} · ${formatXlm(transcript.payload.payment.receipt.amountStroops)} XLM settled at L#${transcript.payload.payment.ledger}`
                    : transcript.payload.kind === 'blocked-by-vault'
                      ? `Blocked on-chain · ${transcript.payload.variant} (#${transcript.payload.code})`
                      : transcript.payload.kind === 'pause-toggled'
                        ? `Vault ${transcript.payload.paused ? 'paused' : 'resumed'} at L#${transcript.payload.ledger}`
                        : `Paid at L#${transcript.payload.kind === 'paid' ? transcript.payload.ledger : '—'}`}
                </div>
                <pre>{JSON.stringify(transcript.payload, null, 2)}</pre>
                {transcript.payload.kind === 'fulfilled' && transcript.payload.payment && (
                  <p style={{ margin: '10px 0 0' }}>
                    <a
                      href={transcript.payload.payment.explorerUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Inspect transaction on stellar.expert
                    </a>
                  </p>
                )}
                {transcript.payload.kind === 'pause-toggled' && (
                  <p style={{ margin: '10px 0 0' }}>
                    <a href={transcript.payload.explorerUrl} target="_blank" rel="noreferrer">
                      Inspect kill-switch transaction on stellar.expert
                    </a>
                  </p>
                )}
              </div>
            )}
          </div>

          {deployment && (
            <div className="addr-list">
              <div className="section-note" style={{ fontWeight: 600 }}>
                Deployed Testnet identities (public)
              </div>
              {(
                [
                  ['Vault', deployment.vaultContractId],
                  ['Owner', deployment.owner],
                  ['Agent', deployment.agent],
                  ['Merchant', deployment.merchant],
                  ['XLM SAC', deployment.tokenContractId],
                ] as const
              ).map(([role, value]) => (
                <div className="addr-row" key={role}>
                  <span className="addr-role">{role}</span>
                  <span className="addr-val mono" title={value}>
                    {shortKey(value, 6, 5)}
                  </span>
                  <button
                    type="button"
                    className="btn btn-quiet"
                    onClick={() => void copyAddress(role, value)}
                    aria-label={`Copy ${role} address`}
                  >
                    {copiedRole === role ? 'Copied' : 'Copy'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </aside>
      </main>
    </div>
  );
}
