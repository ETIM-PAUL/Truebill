import { ConnectButton } from "@rainbow-me/rainbowkit";
import { classifyEvmWindowRejection } from "@qorechain/evm";
import { BaseError, ContractFunctionRevertedError, bytesToHex, type Address } from "viem";
import { useEffect, useState } from "react";
import { useAccount, usePublicClient, useReadContract, useSwitchChain, useWriteContract } from "wagmi";
import { businessRegistryAbi } from "../abi/businessRegistry";
import { PAYOUT_DELAY_SECONDS, cancelPayoutDigest, isAddress0x, requestPayoutDigest, signDigest } from "../lib/binding";
import { BUSINESS_REGISTRY, CHAIN_ID, EXPLORER } from "../lib/config";
import { useKeys } from "../lib/keysContext";

const REVERTS: Record<string, string> = {
  NotRegistered: "That account is not a registered business.",
  SamePayout: "That is already your payout address.",
  InvalidPayout: "The chain rejected that payout address.",
  PayoutChangePending: "A payout change is already pending. Cancel it first, or wait for it to finish.",
  NoPendingPayoutChange: "There is no pending payout change.",
  PayoutChangeNotReady: "The 72-hour waiting period has not finished yet.",
  BadSignature: "The chain rejected the signature. Check the recovery phrase matches the one used to register.",
};

function explain(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError && r.data?.errorName) return REVERTS[r.data.errorName] ?? `The contract refused: ${r.data.errorName}.`;
    const window = classifyEvmWindowRejection(e);
    if (window === "no-pqc-key") return "This account has no registered ML-DSA-87 key on QoreChain. Register one in QoreX first.";
    if (window) return "This account has no usable EVM authorisation window. Open a new one in QoreX, then retry.";
    if (/user rejected|denied/i.test(e.message)) return "You declined the request in your wallet. Nothing was sent.";
    return e.shortMessage;
  }
  return e instanceof Error ? e.message : String(e);
}

export function formatRemaining(seconds: number): string {
  if (seconds <= 0) return "0m";
  const d = Math.floor(seconds / 86400), h = Math.floor((seconds % 86400) / 3600), m = Math.floor((seconds % 3600) / 60);
  return [d ? `${d}d` : "", d || h ? `${h}h` : "", `${m}m`].filter(Boolean).join(" ");
}

const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

export function PayoutSettings() {
  const { address, chainId, isConnected } = useAccount();
  const { switchChain } = useSwitchChain();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();
  const { phrase, setPhrase, kemIndex, setKemIndex, phraseOk, wordCount, keys } = useKeys();

  const wrongChain = isConnected && chainId !== CHAIN_ID;
  const connected = isConnected && !wrongChain;

  // The business being managed. Defaults to the connected account; cancelling may be relayed from a clean wallet.
  const [target, setTarget] = useState("");
  const account = (isAddress0x(target) ? target : address) as Address | undefined;
  const isSelf = !!account && !!address && account.toLowerCase() === address.toLowerCase();

  const business = useReadContract({
    address: BUSINESS_REGISTRY, abi: businessRegistryAbi, functionName: "getBusiness", args: account ? [account] : undefined,
    chainId: CHAIN_ID, query: { enabled: !!BUSINESS_REGISTRY && !!account, refetchInterval: 15000 },
  });
  const b = business.data?.[0];
  const registered = business.data?.[1] === true;
  const pendingAt = b && b.effectiveAt > 0n ? Number(b.effectiveAt) : 0;
  const keysMatch = !!keys && !!b && registered && b.mldsaPubKey.toLowerCase() === bytesToHex(keys.signing.publicKey).toLowerCase();
  const unlocked = connected && registered && keysMatch;

  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => { const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000); return () => clearInterval(t); }, []);
  const remaining = pendingAt ? pendingAt - now : 0;
  const ready = !!pendingAt && remaining <= 0;

  const [newPayout, setNewPayout] = useState("");
  const [ack, setAck] = useState(false);
  const payoutError = newPayout && !isAddress0x(newPayout) ? "Enter a full 0x address (42 characters)." : newPayout && b && newPayout.toLowerCase() === b.payout.toLowerCase() ? "That is already your payout address." : null;

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastTx, setLastTx] = useState<{ label: string; hash: `0x${string}` } | null>(null);

  async function act(label: string, run: () => Promise<`0x${string}`>) {
    setError(null);
    try {
      const hash = await run();
      setBusy("Waiting for QoreChain to confirm…");
      await publicClient!.waitForTransactionReceipt({ hash });
      setLastTx({ label, hash });
      await business.refetch();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(null);
    }
  }

  async function request() {
    if (!keys || !address || !publicClient || !BUSINESS_REGISTRY || !isAddress0x(newPayout)) return;
    await act("Payout change requested", async () => {
      setBusy("Reading your signing counter…");
      const nonce = await publicClient.readContract({ address: BUSINESS_REGISTRY!, abi: businessRegistryAbi, functionName: "nonces", args: [address] });
      const digest = requestPayoutDigest({ chainId: CHAIN_ID, registry: BUSINESS_REGISTRY!, account: address, newPayout: newPayout as Address, nonce });
      setBusy("Checking the message against the contract…");
      const onChain = await publicClient.readContract({ address: BUSINESS_REGISTRY!, abi: businessRegistryAbi, functionName: "requestPayoutDigest", args: [address, newPayout as Address, nonce] });
      if (onChain !== digest) throw new Error("Safety stop: this app and the contract disagree about what to sign. Nothing was sent.");
      setBusy("Signing with your ML-DSA-87 key…");
      const sig = signDigest(keys.signing.secretKey, digest);
      setBusy("Confirm the transaction in your wallet…");
      return writeContractAsync({ address: BUSINESS_REGISTRY!, abi: businessRegistryAbi, functionName: "requestPayoutChange", args: [newPayout as Address, sig], chainId: CHAIN_ID });
    });
    setNewPayout(""); setAck(false);
  }

  async function cancel() {
    if (!keys || !account || !publicClient || !BUSINESS_REGISTRY) return;
    await act("Payout change cancelled", async () => {
      setBusy("Reading the signing counter…");
      const nonce = await publicClient.readContract({ address: BUSINESS_REGISTRY!, abi: businessRegistryAbi, functionName: "nonces", args: [account] });
      const digest = cancelPayoutDigest({ chainId: CHAIN_ID, registry: BUSINESS_REGISTRY!, account, nonce });
      const onChain = await publicClient.readContract({ address: BUSINESS_REGISTRY!, abi: businessRegistryAbi, functionName: "cancelPayoutDigest", args: [account, nonce] });
      if (onChain !== digest) throw new Error("Safety stop: this app and the contract disagree about what to sign. Nothing was sent.");
      setBusy("Signing with your ML-DSA-87 key…");
      const sig = signDigest(keys.signing.secretKey, digest);
      setBusy("Confirm the transaction in your wallet…");
      return writeContractAsync({ address: BUSINESS_REGISTRY!, abi: businessRegistryAbi, functionName: "cancelPayoutChange", args: [account, sig], chainId: CHAIN_ID });
    });
  }

  async function finalize() {
    if (!account || !BUSINESS_REGISTRY) return;
    await act("Payout change applied", async () => {
      setBusy("Confirm the transaction in your wallet…");
      return writeContractAsync({ address: BUSINESS_REGISTRY!, abi: businessRegistryAbi, functionName: "finalizePayoutChange", args: [account], chainId: CHAIN_ID });
    });
  }

  return (
    <>
      <h1>Payout settings</h1>
      <p className="lede">Invoices are only ever paid to your registered payout address. Changing it takes your signature and a 72-hour public delay, so a thief cannot quietly redirect your money.</p>

      {!BUSINESS_REGISTRY && <div className="banner bad" role="alert">No registry is configured. Set <code>VITE_BUSINESS_REGISTRY</code> in <code>app/.env</code>.</div>}

      <section className="step">
        <h2><span className={`num ${connected ? "done" : ""}`}>{connected ? "✓" : 1}</span> Connect your wallet</h2>
        <ConnectButton />
        {wrongChain && (
          <div className="banner warn" role="alert">Your wallet is on the wrong network.{" "}
            <button className="secondary" type="button" onClick={() => switchChain({ chainId: CHAIN_ID })}>Switch to QoreChain testnet</button></div>
        )}
        {connected && !business.isLoading && !registered && <div className="banner warn" role="alert">This account is not a registered business yet. Use “Register” first.</div>}
      </section>

      <section className={`step ${connected ? "" : "locked"}`}>
        <h2><span className={`num ${unlocked ? "done" : ""}`}>{unlocked ? "✓" : 2}</span> Unlock your signing key</h2>
        <label htmlFor="po-phrase">Your 24-word recovery phrase</label>
        <textarea id="po-phrase" autoComplete="off" spellCheck={false} value={phrase} onChange={(e) => setPhrase(e.target.value)} />
        <label htmlFor="po-kem">Encryption key number</label>
        <input id="po-kem" type="text" inputMode="numeric" value={kemIndex} onChange={(e) => setKemIndex(e.target.value.replace(/\D/g, "") || "0")} style={{ maxWidth: 100 }} />
        <p className="hint">Only the signing key is used here. The phrase stays in this browser tab.</p>
        {phrase && !phraseOk && <p className="field-error">That is not a valid 24-word phrase ({wordCount}/24).</p>}
        {phraseOk && registered && !keysMatch && <p className="field-error">These keys do not match the ones registered for this business.</p>}
      </section>

      <section className={`step ${connected ? "" : "locked"}`} aria-live="polite">
        <h2><span className="num">3</span> Your payout address</h2>
        {b && (
          <dl className="kv">
            <dt>Business</dt><dd>{b.name}</dd>
            <dt>Current payout</dt><dd className="mono" data-testid="current-payout">{b.payout}</dd>
          </dl>
        )}

        {pendingAt > 0 && b && (
          <div className={`verdict ${ready ? "grey" : "red"}`} data-testid="pending">
            <div className="big">{ready ? "Ready to apply" : "Payout change pending"}</div>
            <div>New address <span className="mono">{short(b.pendingPayout)}</span></div>
            <div data-testid="countdown">{ready ? "The waiting period is over." : `Takes effect in ${formatRemaining(remaining)}`}</div>
            <p className="hint" style={{ color: "inherit" }}>{ready ? "Anyone can apply it now." : "Until then your current address stays in force, and customers cannot pay your invoices."}</p>
            <div className="row" style={{ justifyContent: "center" }}>
              {ready && <button className="primary" type="button" disabled={!!busy} onClick={finalize}>Apply change</button>}
              <button className="secondary" type="button" disabled={!unlocked || !!busy} onClick={cancel}>Cancel this change</button>
            </div>
            {!unlocked && <p className="hint" style={{ color: "inherit" }}>To cancel, unlock your signing key above. If your wallet is compromised, enter the business account below and cancel from a clean wallet.</p>}
          </div>
        )}

        {!pendingAt && (
          <div className={unlocked && isSelf ? "" : "locked"}>
            <label htmlFor="newpayout">New payout address</label>
            <input id="newpayout" type="text" spellCheck={false} value={newPayout} onChange={(e) => { setNewPayout(e.target.value.trim()); setAck(false); }} aria-invalid={!!payoutError} />
            {payoutError ? <p className="field-error">{payoutError}</p> : <p className="hint">This starts a 72-hour public delay. Customers see the pending change and will not pay until it is final.</p>}
            <label style={{ display: "flex", gap: 8, fontWeight: 400, alignItems: "flex-start" }}>
              <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
              <span>I checked the new address. Invoices will be blocked from payment for 72 hours, then paid only there.</span>
            </label>
            <div className="row">
              <button className="primary" type="button" disabled={!unlocked || !isSelf || !isAddress0x(newPayout) || !!payoutError || !ack || !!busy} onClick={request}>Sign and request change</button>
            </div>
          </div>
        )}
        {!isSelf && <p className="hint">Requesting a change must come from the business account itself.</p>}

        <details style={{ marginTop: 14 }}>
          <summary className="hint">Acting from a different wallet? (cancel a change on a compromised account)</summary>
          <label htmlFor="po-target">Business account</label>
          <input id="po-target" type="text" spellCheck={false} placeholder={address ?? "0x…"} value={target} onChange={(e) => setTarget(e.target.value.trim())} />
        </details>

        {busy && <p className="hint" role="status">{busy}</p>}
        {error && <div className="banner bad" role="alert">{error}</div>}
        {lastTx && <div className="banner ok" role="status">{lastTx.label}. <a href={`${EXPLORER}/tx/${lastTx.hash}`} target="_blank" rel="noreferrer">View transaction</a></div>}
      </section>
    </>
  );
}
