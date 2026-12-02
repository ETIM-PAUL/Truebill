import { useCallback, useEffect, useMemo, useState } from "react";
import { AGENT_URL, EXPLORER } from "../lib/config";
import { AgentApiError, agentClient, describeWindow, withSender, withoutSender, type AgentStatus, type Decision, type Policy } from "../lib/agentApi";
import { isAddress0x } from "../lib/binding";
import { ChecksList } from "./Checks";

const LABEL: Record<Decision["action"], { text: string; cls: string }> = {
  PAY: { text: "Paid", cls: "green" },
  HOLD: { text: "On hold", cls: "amber" },
  REJECT: { text: "Rejected", cls: "red" },
  SKIP: { text: "Skipped", cls: "grey" },
};

const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

export function AgentDashboard() {
  const [url, setUrl] = useState(AGENT_URL);
  const [tokenInput, setTokenInput] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [decisions, setDecisions] = useState<Decision[] | null>(null);
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [draft, setDraft] = useState<Policy | null>(null);
  const [newSender, setNewSender] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);

  const client = useMemo(() => (token ? agentClient(url.replace(/\/+$/, ""), token) : null), [url, token]);

  const refresh = useCallback(async () => {
    if (!client) return;
    try {
      const [s, d] = await Promise.all([client.status(), client.decisions()]);
      setStatus(s);
      setDecisions(d);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not reach the agent.");
      if (e instanceof AgentApiError && e.status === 401) { setToken(null); setStatus(null); }
    }
  }, [client]);

  useEffect(() => {
    if (!client) return;
    void refresh();
    client.policy().then((p) => { setPolicy(p); setDraft(p); }).catch(() => {});
    const t = setInterval(() => void refresh(), 5000);
    return () => clearInterval(t);
  }, [client, refresh]);

  const dirty = !!policy && !!draft && JSON.stringify(policy) !== JSON.stringify(draft);

  async function save(p: Policy) {
    if (!client) return;
    setSaveMsg(null);
    try {
      const saved = await client.savePolicy(p);
      setPolicy(saved);
      setDraft(saved);
      setSaveMsg("Saved. The agent applies it on its next check.");
      setError(null);
    } catch (e) {
      setSaveMsg(null);
      setError(e instanceof Error ? e.message : "Could not save.");
    }
  }

  const approveable = (d: Decision) => d.action === "HOLD" && !!d.issuer && /not on your approved list/.test(d.reasons.join(" "));

  return (
    <>
      <h1>Agent</h1>
      <p className="lede">Your accounts-payable agent pays an invoice only when all six checks pass. A model explains each decision in plain English; it can never change one. The limits below can only make the agent stricter.</p>

      {!token ? (
        <section className="step">
          <h2><span className="num">1</span> Connect to your agent</h2>
          <label htmlFor="agent-url">Agent address</label>
          <input id="agent-url" type="text" spellCheck={false} value={url} onChange={(e) => setUrl(e.target.value.trim())} />
          <label htmlFor="agent-token">Access token</label>
          <input id="agent-token" type="password" autoComplete="off" value={tokenInput} onChange={(e) => setTokenInput(e.target.value)} />
          <p className="hint">The token is the <code>AGENT_API_TOKEN</code> you set for the agent. It stays in this tab.</p>
          <div className="row"><button className="primary" type="button" disabled={tokenInput.length < 16} onClick={() => { setError(null); setToken(tokenInput); }}>Connect</button></div>
          {error && <div className="banner bad" role="alert">{error}</div>}
        </section>
      ) : (
        <>
          <section className="step" aria-live="polite">
            <h2><span className="num done">✓</span> Agent status
              <button className="secondary" type="button" style={{ marginLeft: "auto" }} onClick={() => { setToken(null); setStatus(null); setDecisions(null); }}>Disconnect</button></h2>
            {status && (
              <dl className="kv">
                <dt>Pays from</dt><dd className="mono">{status.address}</dd>
                <dt>Mode</dt><dd>{status.dryRun ? "Dry run: decides and logs, never pays" : "Live"}</dd>
                <dt>Explanations</dt><dd>{status.explainer === "openai" ? "Written by OpenAI" : status.explainer === "claude" ? "Written by Claude" : "Built-in summaries"}</dd>
                {status.lane && <><dt>Payments</dt><dd data-testid="lane-status">{status.lane === "pq" ? "Post-quantum signed: each payment is a native-lane transaction carrying an ML-DSA-87 signature. No EVM window needed." : "Classical EVM transactions (they need an open EVM window)."}</dd></>}
                {status.lane !== "pq" && <><dt>EVM window</dt><dd data-testid="window-status">{describeWindow(status.window).text}</dd></>}
                <dt>Totals</dt><dd>{status.paid} paid · {status.held} on hold · {status.rejected} rejected · {status.skipped} skipped</dd>
              </dl>
            )}
            {status && status.lane !== "pq" && describeWindow(status.window).problem && <div className="banner bad" role="alert" data-testid="window-problem">{describeWindow(status.window).problem}</div>}
            {error && <div className="banner bad" role="alert">{error}</div>}
          </section>

          <section className="step">
            <h2><span className="num">2</span> Decisions</h2>
            {decisions && decisions.length === 0 && <p className="hint">No invoices seen yet. The agent checks for new ones every few seconds.</p>}
            <ul className="decisions">
              {decisions?.map((d, i) => {
                const l = LABEL[d.action];
                const title = d.issuerName ? (d.action === "REJECT" ? `Claims to be ${d.issuerName}` : d.issuerName) : d.issuer ? short(d.issuer) : "Unreadable invoice";
                return (
                  <li key={`${d.key}-${d.ts}-${i}`} className={`decision ${l.cls}`} data-action={d.action}>
                    <div className="dhead">
                      <span className={`badge ${l.cls === "amber" ? "amber" : l.cls}`}>{d.dryRun && d.action === "PAY" ? "Would pay" : l.text}</span>
                      <b>{title}</b>
                      <span className="hint">{d.invoiceId ?? ""}{d.total ? ` · ${d.total} ${d.currency ?? ""}` : ""}</span>
                      <span className="hint" style={{ marginLeft: "auto" }}>{new Date(d.ts).toLocaleString()}</span>
                    </div>
                    <p className="dtext">{d.explanation?.text ?? d.reasons.join(" ")}</p>
                    {d.explanation && <p className="hint">{d.explanation.source === "llm" ? "AI summary. The decision itself comes from the six checks." : "Summary from the checks."}</p>}
                    <details><summary className="hint">Why, and the six checks</summary>
                      <ul>{d.reasons.map((r, j) => (<li key={j}>{r}</li>))}</ul>
                      {d.checks && <ChecksList checks={d.checks.map((c) => ({ ...c, id: c.id as 1 | 2 | 3 | 4 | 5 | 6 }))} />}
                    </details>
                    <div className="row">
                      {d.txHash && <a href={`${EXPLORER}/tx/${d.txHash}`} target="_blank" rel="noreferrer">View payment</a>}
                      {d.lane === "pq" && <span className="badge green" title="Sent as a native-lane transaction carrying an ML-DSA-87 signature">Post-quantum signed</span>}
                      {approveable(d) && policy && (
                        <button className="secondary" type="button" onClick={() => void save(withSender(policy, d.issuer!))}>Approve this sender</button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>

          {draft && (
            <section className="step">
              <h2><span className="num">3</span> Limits</h2>
              <label style={{ display: "flex", gap: 8, fontWeight: 400, alignItems: "flex-start" }}>
                <input type="checkbox" checked={draft.requireAllowlist} onChange={(e) => setDraft({ ...draft, requireAllowlist: e.target.checked })} />
                <span>Only pay senders I have approved. Anyone else, even a genuine registered business, waits for me.</span>
              </label>
              <label htmlFor="maxper">Largest single invoice (optional)</label>
              <input id="maxper" type="text" inputMode="decimal" placeholder="no limit" value={draft.maxPerInvoice ?? ""} onChange={(e) => setDraft({ ...draft, maxPerInvoice: e.target.value.trim() || undefined })} />
              <label htmlFor="daily">Most to pay in 24 hours (optional)</label>
              <input id="daily" type="text" inputMode="decimal" placeholder="no limit" value={draft.dailyCap ?? ""} onChange={(e) => setDraft({ ...draft, dailyCap: e.target.value.trim() || undefined })} />

              <h3 className="sub">Approved senders</h3>
              {draft.allowlist.length === 0 && <p className="hint">None yet.</p>}
              <ul className="chips">
                {draft.allowlist.map((a) => (
                  <li key={a}><span className="mono">{short(a)}</span> <button className="secondary" type="button" aria-label={`Remove ${a}`} onClick={() => setDraft(withoutSender(draft, a))}>✕</button></li>
                ))}
              </ul>
              <div className="row">
                <input id="newsender" type="text" spellCheck={false} placeholder="0x… sender address" value={newSender} onChange={(e) => setNewSender(e.target.value.trim())} style={{ flex: 1, minWidth: 220 }} />
                <button className="secondary" type="button" disabled={!isAddress0x(newSender)} onClick={() => { setDraft(withSender(draft, newSender)); setNewSender(""); }}>Add</button>
              </div>
              <div className="row">
                <button className="primary" type="button" disabled={!dirty} onClick={() => void save(draft)}>Save limits</button>
              </div>
              {saveMsg && <div className="banner ok" role="status">{saveMsg}</div>}
            </section>
          )}
        </>
      )}
    </>
  );
}
