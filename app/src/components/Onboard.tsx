import { ConnectButton } from "@rainbow-me/rainbowkit";
import { classifyEvmWindowRejection } from "@qorechain/evm";
import { bytesToHex, BaseError, ContractFunctionRevertedError, type Address } from "viem";
import { useEffect, useMemo, useState } from "react";
import {
  usePublicClient, useReadContract, useSwitchChain, useWaitForTransactionReceipt, useWriteContract,
} from "wagmi";
import { deriveBusinessKeys, generateBusinessMnemonic, isValidMnemonic, type BusinessKeys } from "truebill-envelope";
import { businessRegistryAbi } from "../abi/businessRegistry";
import { fingerprint, isAddress0x, registerDigest, signDigest, validateName } from "../lib/binding";
import { BUSINESS_REGISTRY, CHAIN_ID, EXPLORER } from "../lib/config";
import { Readiness } from "./Readiness";
import { explainPq, pqSubmit, pqTxUrl } from "../lib/pq";
import { PhraseAccountPanel, SigningChoice, useActor } from "../lib/signing";

const REVERTS: Record<string, string> = {
  AlreadyRegistered: "This account is already registered. Use a different account for another business.",
  BadSignature: "The chain rejected the signature. Check the recovery phrase matches the one used to sign, then try again.",
  InvalidName: "The chain rejected the business name.",
  InvalidPayout: "The chain rejected the payout address.",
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

const pickTwo = (): [number, number] => {
  const a = Math.floor(Math.random() * 24);
  let b = Math.floor(Math.random() * 24);
  while (b === a) b = Math.floor(Math.random() * 24);
  return a < b ? [a, b] : [b, a];
};

export function Onboard() {
  const { switchChain } = useSwitchChain();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();

  // ---- step 2: recovery phrase ----
  const [mode, setMode] = useState<"new" | "import">("new");
  const [phrase, setPhrase] = useState("");
  const [words, setWords] = useState<[number, number]>([0, 1]);
  const [quiz, setQuiz] = useState<[string, string]>(["", ""]);
  const [imported, setImported] = useState("");
  useEffect(() => {
    if (mode === "new" && !phrase) {
      setPhrase(generateBusinessMnemonic());
      setWords(pickTwo());
    }
  }, [mode, phrase]);

  const activePhrase = mode === "new" ? phrase : imported;
  const phraseList = activePhrase.trim().split(/\s+/).filter(Boolean);
  const quizOk = mode === "import" || (quiz[0].trim().toLowerCase() === phraseList[words[0]] && quiz[1].trim().toLowerCase() === phraseList[words[1]]);
  const phraseValid = mode === "new" ? true : isValidMnemonic(imported) && phraseList.length === 24;
  const phraseReady = phraseValid && quizOk;

  // The account that will own the business: the connected wallet, or (post-quantum mode) the account derived from this phrase.
  const { address, isPhrase, wrongChain, connected } = useActor(phraseReady ? activePhrase : null);

  const keys = useMemo<BusinessKeys | null>(() => {
    if (!phraseReady) return null;
    try { return deriveBusinessKeys(activePhrase); } catch { return null; }
  }, [phraseReady, activePhrase]);

  // ---- step 3: details ----
  const [name, setName] = useState("");
  const [payout, setPayout] = useState("");
  useEffect(() => { if (address && !payout) setPayout(address); }, [address, payout]);
  const nameError = name ? validateName(name) : null;
  const payoutError = payout && !isAddress0x(payout) ? "Enter a full 0x address (42 characters)." : null;
  const detailsReady = !!name && !nameError && !!payout && !payoutError;
  const [reviewed, setReviewed] = useState(false);

  // ---- registration state ----
  const existing = useReadContract({
    address: BUSINESS_REGISTRY, abi: businessRegistryAbi, functionName: "getBusiness", args: address ? [address] : undefined,
    chainId: CHAIN_ID, query: { enabled: !!BUSINESS_REGISTRY && !!address },
  });
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | undefined>();
  const receipt = useWaitForTransactionReceipt({ hash: isPhrase ? undefined : (txHash as `0x${string}` | undefined), chainId: CHAIN_ID });
  useEffect(() => { if (receipt.isSuccess) void existing.refetch(); }, [receipt.isSuccess]); // eslint-disable-line react-hooks/exhaustive-deps

  const registered = existing.data?.[1] === true;

  async function register() {
    if (!keys || !address || !publicClient || !BUSINESS_REGISTRY || !isAddress0x(payout)) return;
    setError(null);
    try {
      setStatus("Reading your signing counter…");
      const nonce = await publicClient.readContract({ address: BUSINESS_REGISTRY, abi: businessRegistryAbi, functionName: "nonces", args: [address] });
      const args = { chainId: CHAIN_ID, registry: BUSINESS_REGISTRY, account: address, name, mlkemPublicKey: keys.seal.mlkemPublicKey, payout: payout as Address, nonce };
      const digest = registerDigest(args);

      setStatus("Checking the message against the contract…");
      const onChain = await publicClient.readContract({
        address: BUSINESS_REGISTRY, abi: businessRegistryAbi, functionName: "registerDigest",
        args: [address, name, bytesToHex(keys.seal.mlkemPublicKey), payout as Address, nonce],
      });
      if (onChain !== digest) throw new Error("Safety stop: this app and the contract disagree about what to sign. Nothing was sent.");

      setStatus("Signing with your ML-DSA-87 key…");
      const sig = signDigest(keys.signing.secretKey, digest);

      const regArgs = [name, bytesToHex(keys.signing.publicKey), bytesToHex(keys.seal.mlkemPublicKey), payout as Address, sig] as const;
      if (isPhrase) {
        // One post-quantum-signed native transaction from the phrase's account; no wallet involved.
        const hash = await pqSubmit(activePhrase, [{ address: BUSINESS_REGISTRY, abi: businessRegistryAbi as never, functionName: "register", args: regArgs }], setStatus);
        setTxHash(hash);
        setStatus(null);
        void existing.refetch();
        return;
      }
      setStatus("Confirm the transaction in your wallet…");
      const hash = await writeContractAsync({ address: BUSINESS_REGISTRY, abi: businessRegistryAbi, functionName: "register", args: regArgs, chainId: CHAIN_ID });
      setTxHash(hash);
      setStatus("Waiting for QoreChain to confirm…");
    } catch (e) {
      setStatus(null);
      setError(isPhrase ? explainPq(e) : explain(e));
    }
  }

  const done = registered && !!existing.data;

  return (
    <>
      <h1>Register your business</h1>
      <p className="lede">One identity on QoreChain: a signing key, an encryption key and the only address that can be paid, bound together.</p>

      {!BUSINESS_REGISTRY && (
        <div className="banner bad" role="alert">
          No registry is configured. Deploy the contracts, then set <code>VITE_BUSINESS_REGISTRY</code> in <code>app/.env</code>.
        </div>
      )}

      <section className={`step`}>
        <h2><span className={`num ${connected ? "done" : ""}`}>{connected ? "✓" : 1}</span> {isPhrase ? "Your account" : "Connect your wallet"}</h2>
        <SigningChoice />
        {isPhrase ? <PhraseAccountPanel phrase={phraseReady ? activePhrase : null} /> : <ConnectButton />}
        {wrongChain && (
          <div className="banner warn" role="alert">
            Your wallet is on the wrong network.{" "}
            <button className="secondary" type="button" onClick={() => switchChain({ chainId: CHAIN_ID })}>Switch to QoreChain testnet</button>
          </div>
        )}
        {connected && address && !isPhrase && <Readiness address={address} chainId={CHAIN_ID} />}
      </section>

      {done && existing.data ? (
        <section className="step" aria-live="polite">
          <div className="success">
            <div className="big">✓ Registered: {existing.data[0].name}</div>
            <p className="hint">Your identity is live on QoreChain testnet.</p>
          </div>
          <dl className="kv">
            <dt>Business</dt><dd>{existing.data[0].name}</dd>
            <dt>Payout address</dt><dd className="mono">{existing.data[0].payout}</dd>
            <dt>Signing key (ML-DSA-87)</dt><dd className="mono">{fingerprint(hexBytes(existing.data[0].mldsaPubKey))}</dd>
            <dt>Encryption key (ML-KEM-1024)</dt><dd className="mono">{fingerprint(hexBytes(existing.data[0].mlkemPubKey))}</dd>
            {txHash && (<><dt>Transaction</dt><dd className="mono"><a href={isPhrase ? pqTxUrl(txHash) : `${EXPLORER}/tx/${txHash}`} target="_blank" rel="noreferrer">{txHash}</a>{isPhrase && <> <span className="badge green">Post-quantum signed</span></>}</dd></>)}
          </dl>
        </section>
      ) : (
        <>
          <section className={`step ${connected || isPhrase ? "" : "locked"}`}>
            <h2><span className={`num ${phraseReady ? "done" : ""}`}>{phraseReady ? "✓" : 2}</span> Your recovery phrase</h2>
            <div className="tabs" role="group" aria-label="Phrase source">
              <button type="button" aria-pressed={mode === "new"} onClick={() => setMode("new")}>Create new</button>
              <button type="button" aria-pressed={mode === "import"} onClick={() => setMode("import")}>I already have one</button>
            </div>
            {mode === "new" ? (
              <>
                <div className="phrase" data-testid="phrase">
                  {phraseList.map((w, i) => (<span key={i}><b>{i + 1}</b>{w}</span>))}
                </div>
                <div className="banner warn">
                  These 24 words are your keys. Write them down and keep them offline. Anyone with them can sign as your business; if you lose them, nobody can recover your keys, not even us. They never leave this browser.
                </div>
                <label htmlFor="q1">To confirm you saved it, type word #{words[0] + 1}</label>
                <input id="q1" type="text" autoComplete="off" value={quiz[0]} onChange={(e) => setQuiz([e.target.value, quiz[1]])} />
                <label htmlFor="q2">…and word #{words[1] + 1}</label>
                <input id="q2" type="text" autoComplete="off" value={quiz[1]} onChange={(e) => setQuiz([quiz[0], e.target.value])} />
              </>
            ) : (
              <>
                <label htmlFor="imp">Enter your 24 words, separated by spaces</label>
                <textarea id="imp" autoComplete="off" spellCheck={false} value={imported} onChange={(e) => setImported(e.target.value)} />
                {imported && !phraseValid && <p className="field-error">That is not a valid 24-word phrase. Check spelling and word count ({phraseList.length}/24).</p>}
              </>
            )}
            {keys && (
              <p className="hint">Key fingerprints, to compare after registering: signing <code>{fingerprint(keys.signing.publicKey)}</code>, encryption <code>{fingerprint(keys.seal.mlkemPublicKey)}</code></p>
            )}
          </section>

          <section className={`step ${phraseReady && connected ? "" : "locked"}`}>
            <h2><span className={`num ${detailsReady ? "done" : ""}`}>{detailsReady ? "✓" : 3}</span> Business details</h2>
            <label htmlFor="name">Business name</label>
            <input id="name" type="text" value={name} onChange={(e) => { setName(e.target.value); setReviewed(false); }} aria-invalid={!!nameError} />
            {nameError ? <p className="field-error">{nameError}</p> : <p className="hint">Customers see this name, not your address.</p>}
            <label htmlFor="payout">Payout address</label>
            <input id="payout" type="text" spellCheck={false} value={payout} onChange={(e) => { setPayout(e.target.value.trim()); setReviewed(false); }} aria-invalid={!!payoutError} />
            {payoutError ? <p className="field-error">{payoutError}</p> : <p className="hint">The only address invoices can ever be paid to. Changing it later needs your signature and a 72-hour public delay.</p>}
          </section>

          <section className={`step ${detailsReady && phraseReady && connected ? "" : "locked"}`}>
            <h2><span className="num">4</span> Review and register</h2>
            <dl className="kv">
              <dt>Business</dt><dd>{name || "—"}</dd>
              <dt>Account</dt><dd className="mono">{address}</dd>
              <dt>Payout address</dt><dd className="mono">{payout || "—"}</dd>
            </dl>
            <label style={{ display: "flex", gap: 8, fontWeight: 400, alignItems: "flex-start" }}>
              <input type="checkbox" checked={reviewed} onChange={(e) => setReviewed(e.target.checked)} />
              <span>I checked the payout address. Payments for my invoices will go only there.</span>
            </label>
            <div className="row">
              <button className="primary" type="button" disabled={!reviewed || !keys || !BUSINESS_REGISTRY || !!status} onClick={register}>
                Sign and register
              </button>
            </div>
            {status && <p className="hint" role="status">{status}</p>}
            {receipt.isError && <div className="banner bad" role="alert">The transaction failed on chain. Check the explorer for details.</div>}
            {error && <div className="banner bad" role="alert">{error}</div>}
          </section>
        </>
      )}
    </>
  );
}

function hexBytes(h: string): Uint8Array {
  const s = h.startsWith("0x") ? h.slice(2) : h;
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}
