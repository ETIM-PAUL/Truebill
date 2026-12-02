import { useEffect, useState } from "react";
import { usePublicClient } from "wagmi";
import type { Address } from "viem";
import { ANCHOR_FROM_BLOCK, INVOICE_ANCHOR } from "../lib/config";
import { describeRecord, loadSupplierRecord, type RecordSummary } from "../lib/reputation";
import { crossVmSource } from "../lib/crossvm";

const cache = new Map<string, { at: number; summary: RecordSummary }>();
const TTL_MS = 60_000;

/** A sender's public payment history, read from chain. Facts only: no score, and it says what it cannot show. */
export function TrackRecord({ issuer }: { issuer: Address }) {
  const client = usePublicClient();
  const [summary, setSummary] = useState<RecordSummary | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    const hit = cache.get(issuer.toLowerCase());
    if (hit && Date.now() - hit.at < TTL_MS) { setSummary(hit.summary); setFailed(false); return; }
    if (!client || !INVOICE_ANCHOR) return;
    setSummary(null);
    setFailed(false);
    loadSupplierRecord(client as never, INVOICE_ANCHOR, issuer, ANCHOR_FROM_BLOCK, crossVmSource)
      .then((r) => {
        const s = describeRecord(r);
        cache.set(issuer.toLowerCase(), { at: Date.now(), summary: s });
        if (live) setSummary(s);
      })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [client, issuer]);

  if (failed) return <p className="hint" role="status">Could not load this sender's history. Try again in a moment.</p>;
  if (!summary) return <p className="hint" role="status">Loading this sender's history…</p>;
  return (
    <div className={`track ${summary.standing}`} data-testid="track-record">
      <h3 className="sub">Track record</h3>
      <p className="track-head">{summary.headline}</p>
      <ul>{summary.lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
      <p className="hint">{summary.caveat}</p>
    </div>
  );
}
