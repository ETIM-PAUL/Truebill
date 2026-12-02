import { ConnectButton } from "@rainbow-me/rainbowkit";
import { classifyEvmWindowRejection } from "@qorechain/evm";
import { BaseError, ContractFunctionRevertedError, bytesToHex, type Address } from "viem";
import { useRef, useState } from "react";
import { usePublicClient, useReadContract, useSwitchChain, useWaitForTransactionReceipt, useWriteContract } from "wagmi";
import { formatAmount, sealInvoice, type Invoice } from "truebill-envelope";
import { businessRegistryAbi } from "../abi/businessRegistry";
import { invoiceAnchorAbi } from "../abi/invoiceAnchor";
import { fingerprint, isAddress0x } from "../lib/binding";
import { BUSINESS_REGISTRY, CHAIN_ID, CURRENCY, EXPLORER, INVOICE_ANCHOR, STORE_URL } from "../lib/config";
import { buildInvoice, draftTotal, invoiceIdBytes32, suggestInvoiceId, totalToUnits, type DraftLine } from "../lib/invoiceFlow";
import { useKeys } from "../lib/keysContext";
import { resolveCustomerKey } from "../lib/recipient";
import { putEnvelope } from "../lib/store";
import { explainPq, pqSubmit, pqTxUrl } from "../lib/pq";
import { PhraseAccountPanel, SigningChoice, useActor } from "../lib/signing";

const REVERTS: Record<string, string> = {
  NotRegistered: "This account is not a registered business. Register first.",
  BadSignature: "The chain rejected the invoice signature. Check the recovery phrase matches your registered signing key.",
  AlreadyAnchored: "An invoice with this ID already exists for your business. Use a new invoice ID.",
  ZeroAmount: "The invoice total must be more than zero.",
  InvalidURI: "The envelope address was rejected by the contract.",
};

function explain(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError && r.data?.errorName) return REVERTS[r.data.errorName] ?? `The contract refused: ${r.data.errorName}.`;
    const window = classifyEvmWindowRejection(e);
    if (window === "no-pqc-key") return "This account has no registered ML-DSA-87 key on QoreChain. Register one in QoreX first.";
    if (window) return "This account has no usable EVM authorisation window. Open a new one in QoreX, then retry.";
    if (/user rejected|denied/i.test(e.message)) return "You declined the request in your wallet. Nothing was anchored.";
    return e.shortMessage;
  }
  return e instanceof Error ? e.message : String(e);
}

const emptyLine = (): DraftLine => ({ description: "", qty: "1", unitPrice: "" });
const todayPlus = (days: number) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);

export function CreateInvoice() {
  const { switchChain } = useSwitchChain();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();
  const { phrase, setPhrase, kemIndex, setKemIndex, phraseOk, wordCount, keys } = useKeys();

  // The account that owns the business: the connected wallet, or (post-quantum mode) the account derived from the phrase.
  const { address, isPhrase, wrongChain, connected } = useActor(phraseOk ? phrase : null);

  const business = useReadContract({
    address: BUSINESS_REGISTRY, abi: businessRegistryAbi, functionName: "getBusiness", args: address ? [address] : undefined,
    chainId: CHAIN_ID, query: { enabled: !!BUSINESS_REGISTRY && !!address },
  });
  const registered = business.data?.[1] === true;

  // ---- unlock: keys come from the shared session phrase and must equal the registered ones ----
  const onChain = business.data?.[0];
  const keysMatch = !!keys && !!onChain && registered
    && onChain.mldsaPubKey.toLowerCase() === bytesToHex(keys.signing.publicKey).toLowerCase()
    && onChain.mlkemPubKey.toLowerCase() === bytesToHex(keys.seal.mlkemPublicKey).toLowerCase();
  const unlocked = connected && registered && keysMatch;

  // ---- form ----
  const [customer, setCustomer] = useState("");
  const [invoiceId, setInvoiceId] = useState(() => suggestInvoiceId());
  const [dueDate, setDueDate] = useState(() => todayPlus(14));
  const [memo, setMemo] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([emptyLine()]);
  const total = draftTotal(lines);
  const customerError = customer && !isAddress0x(customer) ? "Enter a full 0x address (42 characters)." : null;
  const selfError = customer && address && customer.toLowerCase() === address.toLowerCase() ? "You cannot invoice your own account." : null;
  const linesOk = lines.every((l) => l.description.trim() && draftTotal([l]) !== null);
  const formReady = unlocked && isAddress0x(customer) && !selfError && !!invoiceId.trim() && !!dueDate && linesOk && !!total && total > 0n;

  // ---- send ----
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | undefined>();
  const [pqDone, setPqDone] = useState(false);
  const [sent, setSent] = useState<{ invoice: Invoice; uri: string; key: `0x${string}` } | null>(null);
  const receipt = useWaitForTransactionReceipt({ hash: isPhrase ? undefined : (txHash as `0x${string}` | undefined), chainId: CHAIN_ID });
  // Keep the same invoice (same nonce) across retries of one send, so a retry anchors the identical hash.
  const pending = useRef<{ form: string; invoice: Invoice } | null>(null);

  async function send() {
    if (!keys || !address || !publicClient || !INVOICE_ANCHOR || !isAddress0x(customer)) return;
    setError(null);
    try {
      const form = JSON.stringify([invoiceId, customer, dueDate, memo, lines]);
      if (pending.current?.form !== form) pending.current = { form, invoice: buildInvoice({ invoiceId, customer, dueDate, memo, lines }, address) };
      const invoice = pending.current.invoice;
      const id32 = invoiceIdBytes32(invoice.invoiceId);

      setStatus("Checking this invoice ID is unused…");
      const key = await publicClient.readContract({ address: INVOICE_ANCHOR, abi: invoiceAnchorAbi, functionName: "invoiceKey", args: [address, id32] });
      if (await publicClient.readContract({ address: INVOICE_ANCHOR, abi: invoiceAnchorAbi, functionName: "exists", args: [key] })) {
        throw new Error("An invoice with this ID already exists for your business. Use a new invoice ID.");
      }

      setStatus("Finding your customer's encryption key…");
      const customerKey = await resolveCustomerKey(publicClient, customer as Address);

      setStatus("Signing and encrypting in your browser…");
      const sealed = sealInvoice({
        invoice,
        issuerSigningKey: keys.signing.secretKey,
        recipients: [{ mlkemPublicKey: customerKey.mlkemPublicKey }, { mlkemPublicKey: keys.seal.mlkemPublicKey }], // customer + your own copy
      });

      setStatus("Uploading the encrypted envelope…");
      const uri = await putEnvelope(STORE_URL, sealed.envelope);

      const anchorArgs = [id32, customer as Address, bytesToHex(sealed.invoiceHash), totalToUnits(invoice), uri, bytesToHex(sealed.signature)] as const;
      if (isPhrase) {
        // One post-quantum-signed native transaction from the phrase's account; no wallet involved.
        const hash = await pqSubmit(phrase, [{ address: INVOICE_ANCHOR, abi: invoiceAnchorAbi as never, functionName: "anchor", args: anchorArgs }], setStatus);
        setTxHash(hash);
        setSent({ invoice, uri, key });
        setPqDone(true);
        setStatus(null);
        return;
      }
      setStatus("Confirm the anchor transaction in your wallet…");
      const hash = await writeContractAsync({ address: INVOICE_ANCHOR, abi: invoiceAnchorAbi, functionName: "anchor", args: anchorArgs, chainId: CHAIN_ID });
      setTxHash(hash);
      setSent({ invoice, uri, key });
      setStatus("Waiting for QoreChain to confirm…");
    } catch (e) {
      setStatus(null);
      setError(isPhrase ? explainPq(e) : explain(e));
    }
  }

  const confirmed = (receipt.isSuccess || pqDone) && !!sent;
  function another() {
    pending.current = null;
    setSent(null); setTxHash(undefined); setPqDone(false); setStatus(null); setError(null);
    setInvoiceId(suggestInvoiceId()); setLines([emptyLine()]); setMemo(""); setCustomer("");
  }

  const setLine = (i: number, patch: Partial<DraftLine>) => setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  return (
    <>
      <h1>New invoice</h1>
      <p className="lede">Signed and encrypted in your browser. Only a fingerprint and a pointer go on chain; the details stay private to you and your customer.</p>

      {(!INVOICE_ANCHOR || !BUSINESS_REGISTRY) && (
        <div className="banner bad" role="alert">
          Contracts are not configured. Deploy them, then set <code>VITE_BUSINESS_REGISTRY</code> and <code>VITE_INVOICE_ANCHOR</code> in <code>app/.env</code>.
        </div>
      )}

      <section className="step">
        <h2><span className={`num ${connected ? "done" : ""}`}>{connected ? "✓" : 1}</span> {isPhrase ? "Your account" : "Connect your wallet"}</h2>
        <SigningChoice />
        {isPhrase ? <PhraseAccountPanel phrase={phraseOk ? phrase : null} /> : <ConnectButton />}
        {wrongChain && (
          <div className="banner warn" role="alert">
            Your wallet is on the wrong network.{" "}
            <button className="secondary" type="button" onClick={() => switchChain({ chainId: CHAIN_ID })}>Switch to QoreChain testnet</button>
          </div>
        )}
        {connected && !business.isLoading && !registered && <div className="banner warn" role="alert">This account is not a registered business yet. Use “Register” first.</div>}
      </section>

      <section className={`step ${(connected && registered) || isPhrase ? "" : "locked"}`}>
        <h2><span className={`num ${unlocked ? "done" : ""}`}>{unlocked ? "✓" : 2}</span> Unlock your signing keys</h2>
        <label htmlFor="phrase">Your 24-word recovery phrase</label>
        <textarea id="phrase" autoComplete="off" spellCheck={false} value={phrase} onChange={(e) => setPhrase(e.target.value)} />
        <label htmlFor="kemidx">Encryption key number</label>
        <input id="kemidx" type="text" inputMode="numeric" value={kemIndex} onChange={(e) => setKemIndex(e.target.value.replace(/\D/g, "") || "0")} style={{ maxWidth: 100 }} />
        <p className="hint">Leave at 0 unless you have rotated your encryption key. The phrase stays in this browser tab.{isPhrase ? " In post-quantum mode it also derives your account, so it must be the phrase you registered with." : ""}</p>
        {phrase && !phraseOk && <p className="field-error">That is not a valid 24-word phrase ({wordCount}/24).</p>}
        {phraseOk && !keysMatch && registered && <p className="field-error">These keys do not match the ones registered for this account. Check the phrase (and the encryption key number).</p>}
        {unlocked && keys && <p className="hint">Matches your registered keys: signing <code>{fingerprint(keys.signing.publicKey)}</code>, encryption <code>{fingerprint(keys.seal.mlkemPublicKey)}</code></p>}
      </section>

      {sent && confirmed ? (
        <section className="step" aria-live="polite">
          <div className="success">
            <div className="big">✓ Invoice {sent.invoice.invoiceId} sent</div>
            <p className="hint">{formatAmount(totalToUnits(sent.invoice))} {CURRENCY} to {sent.invoice.customer.slice(0, 8)}…. It is anchored on QoreChain testnet.</p>
          </div>
          <dl className="kv">
            <dt>Invoice key</dt><dd className="mono">{sent.key}</dd>
            <dt>Encrypted envelope</dt><dd className="mono">{sent.uri}</dd>
            <dt>Transaction</dt><dd className="mono"><a href={isPhrase ? pqTxUrl(txHash!) : `${EXPLORER}/tx/${txHash}`} target="_blank" rel="noreferrer">{txHash}</a>{isPhrase && <> <span className="badge green">Post-quantum signed</span></>}</dd>
          </dl>
          <div className="row"><button className="secondary" type="button" onClick={another}>Create another invoice</button></div>
        </section>
      ) : (
        <section className={`step ${unlocked ? "" : "locked"}`}>
          <h2><span className="num">3</span> Invoice details</h2>
          <label htmlFor="customer">Customer address</label>
          <input id="customer" type="text" spellCheck={false} value={customer} onChange={(e) => setCustomer(e.target.value.trim())} aria-invalid={!!(customerError || selfError)} />
          {customerError || selfError ? <p className="field-error">{customerError ?? selfError}</p> : <p className="hint">They must have an encryption key registered so only they can read it.</p>}
          <label htmlFor="invid">Invoice ID</label>
          <input id="invid" type="text" value={invoiceId} onChange={(e) => setInvoiceId(e.target.value)} maxLength={64} />
          <label htmlFor="due">Due date</label>
          <input id="due" type="date" value={dueDate} min={todayPlus(0)} onChange={(e) => setDueDate(e.target.value)} style={{ padding: "10px 12px", border: "1px solid var(--line)", borderRadius: 8, background: "var(--bg)", color: "var(--ink)", font: "inherit" }} />

          <h3 style={{ margin: "18px 0 0", fontSize: "1rem" }}>Line items ({CURRENCY})</h3>
          {lines.map((l, i) => (
            <div className="line" key={i}>
              <input type="text" aria-label={`Description ${i + 1}`} placeholder="Description" value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} />
              <input type="text" inputMode="numeric" aria-label={`Quantity ${i + 1}`} placeholder="Qty" value={l.qty} onChange={(e) => setLine(i, { qty: e.target.value })} />
              <input type="text" inputMode="decimal" aria-label={`Unit price ${i + 1}`} placeholder="Unit price" value={l.unitPrice} onChange={(e) => setLine(i, { unitPrice: e.target.value })} />
              <button className="secondary" type="button" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines(lines.filter((_, j) => j !== i))}>✕</button>
            </div>
          ))}
          <div className="row"><button className="secondary" type="button" onClick={() => setLines([...lines, emptyLine()])}>Add line</button></div>
          <label htmlFor="memo">Memo (optional)</label>
          <input id="memo" type="text" value={memo} onChange={(e) => setMemo(e.target.value)} />

          <dl className="kv" style={{ marginTop: 16 }}>
            <dt>Total</dt><dd data-testid="total"><b>{total === null ? "—" : `${formatAmount(total)} ${CURRENCY}`}</b></dd>
            <dt>Paid to</dt><dd>Your registered payout address <span className="mono">{onChain?.payout ? `${onChain.payout.slice(0, 8)}…${onChain.payout.slice(-4)}` : ""}</span>. Invoices cannot name another.</dd>
          </dl>
          <div className="row">
            <button className="primary" type="button" disabled={!formReady || !INVOICE_ANCHOR || (!!status && !error)} onClick={send}>Sign, encrypt and send</button>
          </div>
          {status && <p className="hint" role="status">{status}</p>}
          {receipt.isError && <div className="banner bad" role="alert">The transaction failed on chain. Check the explorer for details.</div>}
          {error && <div className="banner bad" role="alert">{error}</div>}
        </section>
      )}
    </>
  );
}
