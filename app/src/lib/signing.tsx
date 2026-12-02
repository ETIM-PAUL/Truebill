import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useAccount } from "wagmi";
import type { Address } from "viem";
import { CHAIN_ID } from "./config";
import { formatQor, phraseAccount, phraseLooksValid, phraseStatus, type PhraseAccount, type PhraseStatus } from "./pq";

export type SigningMode = "wallet" | "phrase";

const Ctx = createContext<{ mode: SigningMode; setMode: (m: SigningMode) => void } | null>(null);

/** How transactions are signed: by a browser wallet (a classical EVM transaction) or by the recovery phrase (a post-quantum-signed one). Memory only. */
export function SigningProvider({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<SigningMode>("wallet");
  return <Ctx.Provider value={{ mode, setMode }}>{children}</Ctx.Provider>;
}

export function useSigningMode() {
  const v = useContext(Ctx);
  if (!v) throw new Error("useSigningMode must be used inside SigningProvider");
  return v;
}

export interface Actor {
  isPhrase: boolean;
  /** The account that sends transactions and owns the business: the connected wallet, or the phrase's account. */
  address: Address | undefined;
  /** The qor1… form of the phrase's account (phrase mode only). */
  cosmos?: string;
  connected: boolean;
  wrongChain: boolean;
}

/** Who is acting. In phrase mode that is the account derived from `phrase`; otherwise the connected wallet. */
export function useActor(phrase: string | null): Actor {
  const { mode } = useSigningMode();
  const wallet = useAccount();
  const [acct, setAcct] = useState<PhraseAccount | null>(null);
  const isPhrase = mode === "phrase";
  useEffect(() => {
    let live = true;
    setAcct(null);
    if (isPhrase && phraseLooksValid(phrase)) phraseAccount(phrase).then((a) => { if (live) setAcct(a); }).catch(() => {});
    return () => { live = false; };
  }, [isPhrase, phrase]);
  if (isPhrase) return { isPhrase, address: acct?.evm, cosmos: acct?.cosmos, connected: !!acct, wrongChain: false };
  const wrongChain = wallet.isConnected && wallet.chainId !== CHAIN_ID;
  return { isPhrase, address: wallet.address, connected: wallet.isConnected && !wrongChain, wrongChain };
}

/** The choice itself. Shown where a screen would otherwise only offer "Connect your wallet". */
export function SigningChoice() {
  const { mode, setMode } = useSigningMode();
  return (
    <fieldset className="choice" data-testid="signing-choice">
      <legend>How do you want to sign transactions?</legend>
      <label className="check">
        <input type="radio" name="signing-mode" checked={mode === "wallet"} onChange={() => setMode("wallet")} />
        <span><b>Browser wallet</b> <span className="hint">A classical EVM transaction. The invoice itself is still signed and encrypted post-quantum.</span></span>
      </label>
      <label className="check">
        <input type="radio" name="signing-mode" checked={mode === "phrase"} onChange={() => setMode("phrase")} />
        <span><b>Recovery phrase (post-quantum)</b> <span className="hint">The whole transaction carries an ML-DSA-87 signature. No wallet needed; the account is derived from your phrase and needs a little QOR for fees.</span></span>
      </label>
    </fieldset>
  );
}

/** Shows the phrase's account, its QOR balance and whether it is ready to send. */
export function PhraseAccountPanel({ phrase }: { phrase: string | null }) {
  const actor = useActor(phrase);
  const [st, setSt] = useState<PhraseStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    setSt(null); setFailed(false);
    if (actor.address && actor.cosmos) phraseStatus({ evm: actor.address, cosmos: actor.cosmos }).then((s) => { if (live) setSt(s); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [actor.address, actor.cosmos, tick]);

  if (!phraseLooksValid(phrase)) return <p className="hint">Enter your 24-word recovery phrase below to use it as your account.</p>;
  if (!actor.address) return <p className="hint" role="status">Deriving your account…</p>;
  const low = st !== null && st.qorUqor < 500_000n;
  return (
    <div data-testid="phrase-account">
      <dl className="kv">
        <dt>Your account</dt><dd className="mono">{actor.address}</dd>
        <dt>Faucet address</dt><dd className="mono">{actor.cosmos}</dd>
        <dt>QOR for fees</dt><dd>{failed ? "Could not read" : st ? `${formatQor(st.qorUqor)} QOR` : "Checking…"}</dd>
        <dt>Post-quantum key</dt><dd>{st ? (st.keyRegistered ? "Registered" : "Registers automatically on your first transaction") : "Checking…"}</dd>
      </dl>
      {low && <div className="banner warn" role="status">This account needs a little test QOR to pay fees (about 0.2 QOR per transaction). Send some to <span className="mono">{actor.cosmos}</span> from the QoreChain faucet, then check again.</div>}
      <div className="row"><button className="secondary" type="button" onClick={() => setTick((t) => t + 1)}>Check again</button></div>
    </div>
  );
}
