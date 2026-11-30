import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { deriveBusinessKeys, isValidMnemonic, type BusinessKeys } from "truebill-envelope";

interface KeysState {
  phrase: string;
  setPhrase: (s: string) => void;
  kemIndex: string;
  setKemIndex: (s: string) => void;
  phraseOk: boolean;
  wordCount: number;
  /** Derived from the phrase; null until it is a valid 24-word phrase. Kept in memory only. */
  keys: BusinessKeys | null;
}

const Ctx = createContext<KeysState | null>(null);

/** One recovery phrase for the whole session, shared by "New invoice" and "Inbox". Never persisted or sent anywhere. */
export function KeysProvider({ children }: { children: ReactNode }) {
  const [phrase, setPhrase] = useState("");
  const [kemIndex, setKemIndex] = useState("0");
  const words = phrase.trim().split(/\s+/).filter(Boolean);
  const phraseOk = words.length === 24 && isValidMnemonic(phrase);
  const keys = useMemo<BusinessKeys | null>(() => {
    if (!phraseOk) return null;
    try { return deriveBusinessKeys(phrase, Number(kemIndex) || 0); } catch { return null; }
  }, [phraseOk, phrase, kemIndex]);
  return <Ctx.Provider value={{ phrase, setPhrase, kemIndex, setKemIndex, phraseOk, wordCount: words.length, keys }}>{children}</Ctx.Provider>;
}

export function useKeys(): KeysState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useKeys must be used inside KeysProvider");
  return v;
}
