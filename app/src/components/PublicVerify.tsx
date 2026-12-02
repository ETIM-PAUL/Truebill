import { useCallback, useEffect, useRef, useState } from "react";
import { formatAmount } from "truebill-envelope";
import { assessName, needsAttention, verifyInvoice, type VerifyResult } from "truebill-verify";
import type { Invoice } from "truebill-envelope";
import { usePublicClient } from "wagmi";
import { viemChainReader } from "../lib/chainReader";
import { registryDirectory } from "../lib/directory";
import { BUSINESS_REGISTRY, CURRENCY, EXPLORER, INVOICE_ANCHOR } from "../lib/config";
import { MAX_FILE_BYTES, lookupPublic, parseInvoiceFile, parseLookup, publicVerdict, type PublicRecord, type PublicVerdict } from "../lib/publicVerify";
import { ChecksList, NameNotice } from "./Checks";
import { TrackRecord } from "./TrackRecord";

type Mode = "id" | "file";
const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

/** Query string after the route in the hash, e.g. #/verify?key=0x… */
function hashParams(): URLSearchParams {
  const h = window.location.hash;
  const i = h.indexOf("?");
  return new URLSearchParams(i >= 0 ? h.slice(i + 1) : "");
}

export function PublicVerify() {
  const client = usePublicClient();
  const configured = !!BUSINESS_REGISTRY && !!INVOICE_ANCHOR;
  const initialKey = useRef(hashParams().get("key") ?? "");

  const [mode, setMode] = useState<Mode>("id");
  const [idInput, setIdInput] = useState(initialKey.current);
  const [invoiceId, setInvoiceId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [record, setRecord] = useState<{ rec: PublicRecord | null; verdict: PublicVerdict } | null>(null);
  const [fileText, setFileText] = useState("");
  const [fileResult, setFileResult] = useState<{ invoice: Invoice; result: VerifyResult } | null>(null);
  const [copied, setCopied] = useState(false);
  const [shareNote, setShareNote] = useState<string | null>(null);

  const lookup = useCallback(async (keyOrIssuer: string, id: string) => {
    setError(null);
    setRecord(null);
    setShareNote(null);
    if (!client || !configured) return;
    setBusy(true);
    try {
      const input = parseLookup(keyOrIssuer, id);
      const rec = await lookupPublic(client as never, BUSINESS_REGISTRY!, INVOICE_ANCHOR!, input, registryDirectory(client, BUSINESS_REGISTRY!));
      setRecord({ rec, verdict: publicVerdict(rec) });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not look that up.");
    } finally {
      setBusy(false);
    }
  }, [client, configured]);

  // A shared link (#/verify?key=0x…) checks itself on arrival.
  useEffect(() => {
    if (initialKey.current && client && configured) void lookup(initialKey.current, "");
  }, [client, configured, lookup]);

  // Clicking another shared link while already on this page checks that one too.
  useEffect(() => {
    const on = () => {
      const k = hashParams().get("key");
      if (!k || !window.location.hash.startsWith("#/verify")) return;
      setMode("id");
      setIdInput(k);
      void lookup(k, "");
    };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, [lookup]);

  async function checkFile(text: string) {
    setError(null);
    setFileResult(null);
    if (!client || !configured) return;
    setBusy(true);
    try {
      const { invoice, signature } = parseInvoiceFile(text);
      const result = await verifyInvoice({ invoice, signature, chain: viemChainReader(client as never, BUSINESS_REGISTRY!, INVOICE_ANCHOR!, registryDirectory(client, BUSINESS_REGISTRY!)) }); // no opener: public check
      setFileResult({ invoice, result });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not check that file.");
    } finally {
      setBusy(false);
    }
  }

  async function onFile(f: File | undefined) {
    if (!f) return;
    if (f.size > MAX_FILE_BYTES) { setError("That file is too large to be an invoice."); return; }
    const t = await f.text();
    setFileText(t);
    void checkFile(t);
  }

  async function copyText(text: string): Promise<boolean> {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through to the legacy path */ }
    try {
      const ta = document.createElement("textarea");
      ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch { return false; }
  }

  // Native share sheet where the browser has one; otherwise (most desktop browsers) copy the link and say so.
  async function shareResult(title: string, text: string) {
    setShareNote(null);
    if (typeof navigator.share === "function") {
      try { await navigator.share({ title, text, url: link }); return; }
      catch (e) { if (e instanceof DOMException && e.name === "AbortError") return; /* else fall back to copying */ }
    }
    setShareNote((await copyText(link)) ? "Link copied. Paste it to share." : "Could not share. Copy the link from the address bar.");
  }

  const link = record?.rec ?`${window.location.origin}${window.location.pathname}#/verify?key=${record.rec.key}` : "";

  return (
    <>
      <h1>Verify an invoice</h1>
      <p className="lede">No account, no wallet. Check whether an invoice is real before you pay it. This page only ever sees public chain data and whatever file you choose to give it.</p>

      {!configured && <div className="banner bad" role="alert">Contracts are not configured. Set <code>VITE_BUSINESS_REGISTRY</code> and <code>VITE_INVOICE_ANCHOR</code> in <code>app/.env</code>.</div>}

      <div className="tabs inline" role="group" aria-label="How to check">
        <button type="button" aria-pressed={mode === "id"} onClick={() => { setMode("id"); setError(null); }}>Look up by ID</button>
        <button type="button" aria-pressed={mode === "file"} onClick={() => { setMode("file"); setError(null); }}>Check an invoice file</button>
      </div>

      {mode === "id" ? (
        <section className="step">
          <label htmlFor="v-key">Invoice key, or the issuer's address</label>
          <input id="v-key" type="text" spellCheck={false} placeholder="0x…" value={idInput} onChange={(e) => setIdInput(e.target.value)} />
          <label htmlFor="v-id">Invoice ID (only if you entered an issuer address)</label>
          <input id="v-id" type="text" placeholder="INV-2026-0042" value={invoiceId} onChange={(e) => setInvoiceId(e.target.value)} />
          <div className="row"><button className="primary" type="button" disabled={busy || !configured || !idInput.trim()} onClick={() => void lookup(idInput, invoiceId)}>{busy ? "Checking…" : "Check"}</button></div>
          {error && <div className="banner bad" role="alert">{error}</div>}
          {record && (
            <div aria-live="polite">
              <div className={`verdict ${record.verdict.tone}`} data-testid="verdict"><div className="big">{record.verdict.tone === "green" ? "✓ " : record.verdict.tone === "red" ? "✕ " : ""}{record.verdict.headline}</div><div>{record.verdict.detail}</div></div>
              {record.rec && (
                <>
                  <dl className="kv">
                    <dt>Recorded by</dt><dd>{record.rec.issuerName || "Unregistered sender"}{record.rec.issuerVerified ? " · verified business" : ""} <span className="hint mono">{short(record.rec.issuer)}</span></dd>
                    <dt>Addressed to</dt><dd className="mono">{short(record.rec.customer)}</dd>
                    <dt>Declared amount</dt><dd>{formatAmount(record.rec.amount)} {CURRENCY}</dd>
                    <dt>Recorded</dt><dd>{new Date(record.rec.anchoredAt * 1000).toLocaleString()}</dd>
                    <dt>Invoice key</dt><dd className="mono">{record.rec.key}</dd>
                  </dl>
                  {record.rec.issuerName && <TrackRecord issuer={record.rec.issuer} />}
                  <p className="hint">The amount and customer are declared by the sender when recording. The recipient's own check compares them with the invoice itself.</p>
                  <div className="row">
                    <button className="secondary" type="button" onClick={() => { void navigator.clipboard?.writeText(link).then(() => setCopied(true)).catch(() => {}); }}>{copied ? "Link copied" : "Copy a link to this result"}</button>
                    <button className="secondary" type="button" onClick={() => void shareResult(`${record.verdict.headline} · TrueBill`, record.verdict.detail)}>Share</button>
                    {shareNote && <span className="hint" role="status">{shareNote}</span>}
                    <a href={`${EXPLORER}/address/${record.rec.issuer}`} target="_blank" rel="noreferrer">Sender on the explorer</a>
                  </div>
                </>
              )}
            </div>
          )}
        </section>
      ) : (
        <section className="step">
          <p className="hint" style={{ marginTop: 0 }}>Got an invoice file from the recipient (“Download verifiable copy”)? Drop it here. It is checked in your browser against the chain: nothing is uploaded anywhere.</p>
          <label htmlFor="v-file">Choose a file</label>
          <input id="v-file" type="file" accept="application/json,.json" onChange={(e) => void onFile(e.target.files?.[0])} />
          <label htmlFor="v-text">…or paste its contents</label>
          <textarea id="v-text" className="file" spellCheck={false} value={fileText} onChange={(e) => setFileText(e.target.value)} />
          <div className="row"><button className="primary" type="button" disabled={busy || !configured || !fileText.trim()} onClick={() => void checkFile(fileText)}>{busy ? "Checking…" : "Check this file"}</button></div>
          {error && <div className="banner bad" role="alert">{error}</div>}
          {fileResult && <FileVerdict invoice={fileResult.invoice} result={fileResult.result} />}
        </section>
      )}
    </>
  );
}

function FileVerdict({ invoice, result }: { invoice: Invoice; result: VerifyResult }) {
  const name = result.context.issuerName;
  const failed = result.checks.filter((c) => !c.passed);
  const nameDoubt = result.context.issuerName ? needsAttention(assessName({ name: result.context.issuerName, verified: !!result.context.issuerVerified, lookalikes: result.context.lookalikes, unknown: result.context.lookalikesUnknown }).status) : false;
  const paidOnly = !result.verified && failed.length === 1 && failed[0]!.id === 6 && result.context.paid;
  return (
    <div aria-live="polite">
      {result.verified && !nameDoubt && <div className="verdict green" data-testid="verdict"><div className="big">✓ Genuine: {name}</div><div>Every check that applies passed. The sender really issued this invoice and it matches the chain.</div></div>}
      {result.verified && nameDoubt && <div className="verdict amber" data-testid="verdict"><div className="big">Signed and recorded, but check the sender</div><div>Every check passed, so this address really issued the invoice. The name it uses is shared with other businesses, so make sure it is the one you mean.</div></div>}
      <NameNotice context={result.context} />
      {paidOnly && <div className="verdict grey" data-testid="verdict"><div className="big">Genuine, already paid</div><div>This is a real invoice from {name} and it has been settled.</div></div>}
      {!result.verified && !paidOnly && <div className="verdict red" data-testid="verdict"><div className="big">✕ Do not pay</div><div>{name ? `Claims to be from ${name}, but` : "This invoice"} failed {failed.length} of the checks below.</div></div>}
      <h3 className="sub">Checks</h3>
      <ChecksList checks={result.checks} />
      <h3 className="sub">What the file says</h3>
      <dl className="kv">
        <dt>Invoice</dt><dd>{invoice.invoiceId}</dd>
        <dt>Claimed sender</dt><dd>{name ?? "Unregistered"} <span className="hint mono">{short(invoice.issuer)}</span></dd>
        <dt>Total</dt><dd>{invoice.total} {invoice.currency}</dd>
        <dt>Due</dt><dd>{invoice.dueAt.slice(0, 10)}</dd>
      </dl>
      <p className="hint">“Addressed to you” is not checked here: this page does not know who you are.</p>
    </div>
  );
}
