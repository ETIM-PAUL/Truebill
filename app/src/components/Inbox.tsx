import { ConnectButton } from "@rainbow-me/rainbowkit";
import { classifyEvmWindowRejection } from "@qorechain/evm";
import { BaseError, ContractFunctionRevertedError, type Address, type Hex } from "viem";
import { useCallback, useEffect, useState } from "react";
import { usePublicClient, useSwitchChain, useWriteContract } from "wagmi";
import { EnvelopeError, formatAmount, openInvoice, parseAmount, type Invoice } from "truebill-envelope";
import { anchorsFromCalls, assessName, needsAttention, verifyInvoice, type VerifyResult } from "truebill-verify";
import { invoiceAnchorAbi } from "../abi/invoiceAnchor";
import { ANCHOR_FROM_BLOCK, BUSINESS_REGISTRY, CHAIN_ID, CURRENCY, EXPLORER, INVOICE_ANCHOR, PAY_TOKEN, TRUSTED_STORE_ORIGINS } from "../lib/config";
import { viemChainReader } from "../lib/chainReader";
import { erc20Abi } from "../lib/erc20";
import { useKeys } from "../lib/keysContext";
import { getEnvelope } from "../lib/store";
import { scanLogs } from "../lib/logScan";
import { ChecksList, NameNotice } from "./Checks";
import { TrackRecord } from "./TrackRecord";
import { registryDirectory } from "../lib/directory";
import { crossVmSource } from "../lib/crossvm";
import { buildInvoiceFile } from "../lib/publicVerify";
import { explainPq, pqSubmit, pqTxUrl, type ContractCall } from "../lib/pq";
import { PhraseAccountPanel, SigningChoice, useActor } from "../lib/signing";

type Item =
  | { state: "ok"; key: Hex; uri: string; invoice: Invoice; signature: Uint8Array; result: VerifyResult }
  | { state: "unreadable"; key: Hex; uri: string; reason: string };

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** "Paid" is not a red flag: all other checks pass and the only failure is that it is already settled. */
export function displayStatus(r: VerifyResult): "verified" | "paid" | "failed" {
  if (r.verified) return "verified";
  const failed = r.checks.filter((c) => !c.passed).map((c) => c.id);
  return r.context.paid && failed.length === 1 && failed[0] === 6 ? "paid" : "failed";
}

const REVERTS: Record<string, string> = {
  NotCustomer: "Only the customer named on the invoice can pay it.",
  AlreadyPaid: "This invoice is already paid.",
  IsDisputed: "This invoice has been disputed and cannot be paid.",
  TransferFailed: "The payment could not be completed. Check your fUSD balance and try again.",
  NoPayoutAddress: "The sender has no payout address on record.",
};
function explain(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError && r.data?.errorName) return REVERTS[r.data.errorName] ?? `The contract refused: ${r.data.errorName}.`;
    const window = classifyEvmWindowRejection(e);
    if (window === "no-pqc-key") return "This account has no registered ML-DSA-87 key on QoreChain. Register one in QoreX first.";
    if (window) return "This account has no usable EVM authorisation window. Open a new one in QoreX, then retry.";
    if (/user rejected|denied/i.test(e.message)) return "You declined the request in your wallet. Nothing was paid.";
    return e.shortMessage;
  }
  return e instanceof Error ? e.message : String(e);
}

export function Inbox() {
  const { switchChain } = useSwitchChain();
  const publicClient = usePublicClient();
  const { phrase, setPhrase, kemIndex, setKemIndex, phraseOk, wordCount, keys } = useKeys();
  // The account invoices are addressed to: the connected wallet, or (post-quantum mode) the account derived from the phrase.
  const { address, isPhrase, wrongChain, connected } = useActor(phraseOk ? phrase : null);
  const ready = connected && !!keys && !!INVOICE_ANCHOR && !!BUSINESS_REGISTRY;

  const [items, setItems] = useState<Item[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<Hex | null>(null);

  const verifyOne = useCallback(async (key: Hex, uri: string): Promise<Item> => {
    if (!publicClient || !keys || !address || !INVOICE_ANCHOR || !BUSINESS_REGISTRY) return { state: "unreadable", key, uri, reason: "Not ready." };
    let invoice: Invoice, signature: Uint8Array;
    try {
      const envelope = await getEnvelope(uri, { allowedOrigins: TRUSTED_STORE_ORIGINS });
      const opened = openInvoice({ envelope, keys: keys.seal });
      invoice = opened.invoice;
      signature = opened.signature;
    } catch (e) {
      if (e instanceof EnvelopeError && e.code === "NOT_A_RECIPIENT") return { state: "unreadable", key, uri, reason: "This invoice was not encrypted to your keys. Check your recovery phrase and encryption key number." };
      return { state: "unreadable", key, uri, reason: e instanceof Error ? e.message : "Could not open this invoice." };
    }
    const result = await verifyInvoice({ invoice, signature, openerAddress: address, chain: viemChainReader(publicClient, BUSINESS_REGISTRY, INVOICE_ANCHOR, registryDirectory(publicClient, BUSINESS_REGISTRY)) });
    return { state: "ok", key, uri, invoice, signature, result };
  }, [publicClient, keys, address]);

  const load = useCallback(async () => {
    if (!publicClient || !address || !INVOICE_ANCHOR) return;
    setLoading(true);
    setLoadError(null);
    try {
      const logs = await scanLogs(
        () => publicClient.getBlockNumber({ cacheTime: 0 }),
        ANCHOR_FROM_BLOCK,
        (r) => publicClient.getContractEvents({ address: INVOICE_ANCHOR, abi: invoiceAnchorAbi, eventName: "InvoiceAnchored", args: { customer: address }, fromBlock: r.from, toBlock: r.to }),
      );
      const seen = new Set<string>();
      const fromLogs = logs.filter((l) => !seen.has(l.args.key as string) && !!seen.add(l.args.key as string)).map((l) => ({ key: l.args.key as Hex, uri: l.args.ciphertextURI as string }));
      // Invoices a supplier sent with a post-quantum-signed transaction emit no EVM logs; find them by their calls.
      const viaPq: { key: Hex; uri: string }[] = [];
      try {
        const { calls } = await crossVmSource(INVOICE_ANCHOR, Number(ANCHOR_FROM_BLOCK));
        for (const a of anchorsFromCalls(calls)) if (a.customer === address.toLowerCase() && !seen.has(a.key) && !!seen.add(a.key)) viaPq.push({ key: a.key, uri: a.ciphertextURI });
      } catch {
        setLoadError("Could not check for invoices sent with post-quantum signatures. The rest are shown; refresh to retry.");
      }
      const found = [...fromLogs, ...viaPq].reverse(); // newest first, each invoice once
      setItems(await Promise.all(found.map((f) => verifyOne(f.key, f.uri))));
    } catch (e) {
      setItems(null);
      setLoadError(e instanceof Error ? `Could not load your invoices: ${e.message}` : "Could not load your invoices.");
    } finally {
      setLoading(false);
    }
  }, [publicClient, address, verifyOne]);

  useEffect(() => { if (ready) void load(); }, [ready, load]);

  const sel = items?.find((i) => i.key === selected) ?? null;

  return (
    <>
      <h1>Inbox</h1>
      <p className="lede">Invoices sent to you. Each one is decrypted here and checked against the chain before you can pay.</p>

      {(!INVOICE_ANCHOR || !BUSINESS_REGISTRY) && (
        <div className="banner bad" role="alert">Contracts are not configured. Set <code>VITE_BUSINESS_REGISTRY</code> and <code>VITE_INVOICE_ANCHOR</code> in <code>app/.env</code>.</div>
      )}

      <section className="step">
        <h2><span className={`num ${connected ? "done" : ""}`}>{connected ? "✓" : 1}</span> {isPhrase ? "Your account" : "Connect your wallet"}</h2>
        <SigningChoice />
        {isPhrase ? <PhraseAccountPanel phrase={phraseOk ? phrase : null} /> : <ConnectButton />}
        {wrongChain && (
          <div className="banner warn" role="alert">Your wallet is on the wrong network.{" "}
            <button className="secondary" type="button" onClick={() => switchChain({ chainId: CHAIN_ID })}>Switch to QoreChain testnet</button></div>
        )}
      </section>

      <section className={`step ${connected || isPhrase ? "" : "locked"}`}>
        <h2><span className={`num ${keys ? "done" : ""}`}>{keys ? "✓" : 2}</span> Unlock your encryption key</h2>
        <label htmlFor="inbox-phrase">Your 24-word recovery phrase</label>
        <textarea id="inbox-phrase" autoComplete="off" spellCheck={false} value={phrase} onChange={(e) => setPhrase(e.target.value)} />
        <label htmlFor="inbox-kem">Encryption key number</label>
        <input id="inbox-kem" type="text" inputMode="numeric" value={kemIndex} onChange={(e) => setKemIndex(e.target.value.replace(/\D/g, "") || "0")} style={{ maxWidth: 100 }} />
        <p className="hint">The phrase stays in this browser tab. It is what lets you read invoices addressed to you.</p>
        {phrase && !phraseOk && <p className="field-error">That is not a valid 24-word phrase ({wordCount}/24).</p>}
      </section>

      {sel && sel.state === "ok" ? (
        <Detail
          item={sel}
          account={address as Address}
          pqPhrase={isPhrase ? phrase : undefined}
          onBack={() => setSelected(null)}
          onChanged={async () => { const fresh = await verifyOne(sel.key, sel.uri); setItems((cur) => cur?.map((i) => (i.key === sel.key ? fresh : i)) ?? cur); }}
        />
      ) : (
        <section className={`step ${ready ? "" : "locked"}`} aria-live="polite">
          <h2><span className="num">3</span> Your invoices
            <button className="secondary" type="button" style={{ marginLeft: "auto" }} disabled={loading || !ready} onClick={() => void load()}>Refresh</button></h2>
          {loading && <p className="hint" role="status">Loading and checking your invoices…</p>}
          {loadError && <div className="banner bad" role="alert">{loadError}</div>}
          {items && items.length === 0 && !loading && <p className="hint">No invoices have been sent to this account yet.</p>}
          <ul className="inbox">
            {items?.map((it) => (
              <li key={it.key}>
                {it.state === "ok" ? <Row item={it} onOpen={() => setSelected(it.key)} /> : (
                  <div className="row-item"><div><b>Can't open this invoice</b><div className="hint">{it.reason}</div></div><span className="badge grey">Unreadable</span></div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function downloadCopy(item: Extract<Item, { state: "ok" }>) {
  const blob = new Blob([JSON.stringify(buildInvoiceFile(item.invoice, item.signature), null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${item.invoice.invoiceId}.truebill.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Badge({ r }: { r: VerifyResult }) {
  const s = displayStatus(r);
  const failedCount = r.checks.filter((c) => !c.passed).length;
  if (s === "verified") return <span className="badge green">✓ Verified</span>;
  if (s === "paid") return <span className="badge grey">Paid</span>;
  return <span className="badge red">✕ {failedCount} {failedCount === 1 ? "check" : "checks"} failed</span>;
}

function Row({ item, onOpen }: { item: Extract<Item, { state: "ok" }>; onOpen: () => void }) {
  const { invoice, result } = item;
  const name = result.context.issuerName;
  const status = displayStatus(result);
  // A failed invoice only CLAIMS to be from this business; never present the name as established.
  const title = name ? (status === "failed" ? `Claims to be ${name}` : name) : "Unregistered sender";
  return (
    <button type="button" className="row-item" onClick={onOpen} aria-label={`Open invoice ${invoice.invoiceId}`}>
      <div>
        <b>{title}</b>
        <div className="hint">{invoice.invoiceId} · due {invoice.dueAt.slice(0, 10)}{name ? "" : ` · claims to be ${short(invoice.issuer)}`}</div>
      </div>
      <div className="amt">{invoice.total} {invoice.currency}</div>
      <Badge r={result} />
    </button>
  );
}

function Detail({ item, account, pqPhrase, onBack, onChanged }: {
  item: Extract<Item, { state: "ok" }>; account: Address; /** Set in post-quantum mode: pay with a hybrid-signed native transaction from the phrase's account. */ pqPhrase?: string; onBack: () => void; onChanged: () => Promise<void>;
}) {
  const { writeContractAsync: write } = useWriteContract();
  const { invoice, result } = item;
  const publicClient = usePublicClient();
  const status = displayStatus(result);
  const name = result.context.issuerName;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paidTx, setPaidTx] = useState<string | null>(null);
  // Every check can pass for a look-alike sender, so a shared or unconfirmed name needs the person's say-so before paying.
  const nameDoubt = !!name && needsAttention(assessName({ name, verified: !!result.context.issuerVerified, lookalikes: result.context.lookalikes, unknown: result.context.lookalikesUnknown }).status);
  const [senderConfirmed, setSenderConfirmed] = useState(false);
  const amount = parseAmount(invoice.total, "total");

  async function pay() {
    if (!publicClient || !INVOICE_ANCHOR || status !== "verified" || (nameDoubt && !senderConfirmed)) return;
    setError(null);
    try {
      setBusy("Checking your balance…");
      const balance = await publicClient.readContract({ address: PAY_TOKEN, abi: erc20Abi, functionName: "balanceOf", args: [account] });
      if (balance < amount) throw new Error(`Your ${CURRENCY} balance (${formatAmount(balance)}) is lower than the invoice total (${invoice.total}).`);
      const allowance = await publicClient.readContract({ address: PAY_TOKEN, abi: erc20Abi, functionName: "allowance", args: [account, INVOICE_ANCHOR] });
      if (pqPhrase) {
        // Approve (only if needed) and pay in ONE post-quantum-signed transaction. The contract still pays only the registered payout.
        const calls: ContractCall[] = [];
        if (allowance < amount) calls.push({ address: PAY_TOKEN, abi: erc20Abi as never, functionName: "approve", args: [INVOICE_ANCHOR, amount] });
        calls.push({ address: INVOICE_ANCHOR, abi: invoiceAnchorAbi as never, functionName: "pay", args: [item.key] });
        const hash = await pqSubmit(pqPhrase, calls, setBusy);
        setPaidTx(hash);
        await onChanged();
        return;
      }
      if (allowance < amount) {
        setBusy(`Approve exactly ${invoice.total} ${CURRENCY} in your wallet…`);
        const ah = await write({ address: PAY_TOKEN, abi: erc20Abi, functionName: "approve", args: [INVOICE_ANCHOR, amount], chainId: CHAIN_ID });
        setBusy("Waiting for the approval to confirm…");
        await publicClient.waitForTransactionReceipt({ hash: ah });
      }
      setBusy("Confirm the payment in your wallet…");
      const ph = await write({ address: INVOICE_ANCHOR, abi: invoiceAnchorAbi, functionName: "pay", args: [item.key], chainId: CHAIN_ID });
      setBusy("Waiting for QoreChain to confirm…");
      const rc = await publicClient.waitForTransactionReceipt({ hash: ph });
      if (rc.status !== "success") throw new Error("The payment transaction failed on chain. Nothing was paid.");
      setPaidTx(ph);
      await onChanged();
    } catch (e) {
      setError(pqPhrase ? explainPq(e) : explain(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="step" aria-live="polite">
      <div className="row"><button className="secondary" type="button" onClick={onBack}>← Back to inbox</button></div>

      {status === "verified" && !nameDoubt && <div className="verdict green"><div className="big">✓ Verified: {name}</div><div>All six checks passed. Safe to pay.</div></div>}
      {status === "verified" && nameDoubt && <div className="verdict amber"><div className="big">Check the sender before paying</div><div>All six checks passed, so this address really issued the invoice. Its name is shared with other businesses.</div></div>}
      {status === "verified" && <NameNotice context={result.context} />}
      {status === "paid" && <div className="verdict grey"><div className="big">Paid: {name}</div><div>This invoice has been settled.</div></div>}
      {status === "failed" && <div className="verdict red"><div className="big">✕ Do not pay</div><div>{name ? `Claims to be from ${name}, but` : "This invoice"} failed {result.checks.filter((c) => !c.passed).length} of 6 safety checks.</div></div>}

      <h3 className="sub">Safety checks</h3>
      <ChecksList checks={result.checks} />

      {name && <TrackRecord issuer={invoice.issuer as Address} />}

      <h3 className="sub">Invoice {invoice.invoiceId}</h3>
      <dl className="kv">
        <dt>From</dt><dd>{name ?? "Unregistered sender"} <span className="hint mono">{short(invoice.issuer)}</span></dd>
        <dt>Issued</dt><dd>{invoice.issuedAt.slice(0, 10)}</dd>
        <dt>Due</dt><dd>{invoice.dueAt.slice(0, 10)}</dd>
        {invoice.memo && (<><dt>Memo</dt><dd>{invoice.memo}</dd></>)}
      </dl>
      <table className="lines">
        <thead><tr><th>Item</th><th>Qty</th><th>Unit</th><th>Amount</th></tr></thead>
        <tbody>
          {invoice.lines.map((l, i) => (
            <tr key={i}><td>{l.description}</td><td>{l.qty}</td><td>{l.unitPrice}</td><td>{formatAmount(BigInt(l.qty) * parseAmount(l.unitPrice))}</td></tr>
          ))}
        </tbody>
        <tfoot><tr><td colSpan={3}>Total</td><td><b>{invoice.total} {invoice.currency}</b></td></tr></tfoot>
      </table>
      {result.context.payout && <p className="hint">Payment goes only to the sender's registered payout address <span className="mono">{short(result.context.payout)}</span>. Invoices cannot name another.</p>}

      <div className="row">
        <button className="secondary" type="button" onClick={() => downloadCopy(item)}>Download verifiable copy</button>
      </div>
      <p className="hint">A file anyone can check on the public Verify page without seeing anything else. It contains this invoice, so share it only with people who should see it.</p>

      {status === "verified" && nameDoubt && (
        <label className="check"><input type="checkbox" checked={senderConfirmed} onChange={(e) => setSenderConfirmed(e.target.checked)} /> I have confirmed with the sender, by a channel I already trust, that this address is the business I mean.</label>
      )}
      <div className="row">
        <button className="primary" type="button" disabled={status !== "verified" || !!busy || (nameDoubt && !senderConfirmed)} onClick={pay}>
          {status === "verified" ? `Pay ${invoice.total} ${invoice.currency}` : status === "paid" ? "Already paid" : "Pay (disabled: checks failed)"}
        </button>
      </div>
      {busy && <p className="hint" role="status">{busy}</p>}
      {error && <div className="banner bad" role="alert">{error}</div>}
      {paidTx && <div className="banner ok" role="status">Paid. <a href={pqPhrase ? pqTxUrl(paidTx) : `${EXPLORER}/tx/${paidTx}`} target="_blank" rel="noreferrer">View transaction</a>{pqPhrase && <> <span className="badge green">Post-quantum signed</span></>}</div>}
    </section>
  );
}
