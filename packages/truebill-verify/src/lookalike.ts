/**
 * Look-alike business names.
 *
 * Anyone can register any display name, so a scammer can register "Acme Supplies" from a second address and
 * issue invoices that pass every cryptographic check (valid signature, recorded on chain, own payout). The
 * address is the identity; the name is a claim. This module finds other registered businesses whose names a
 * person could mistake for this one, so callers can warn or hold instead of trusting the name.
 *
 * Pure: no chain access. `viem.ts` supplies the list of registered names.
 */

export interface DirectoryEntry {
  account: string;
  name: string;
}

export interface Lookalike extends DirectoryEntry {
  /** "same": identical once case, spacing, punctuation, accents and look-alike letters are ignored. "similar": one typo apart. */
  kind: "same" | "similar";
  /** True when an attester has verified this business (set by the chain adapter, not by this module). */
  verified: boolean;
}

/** Letters that look like another letter. Applied after Unicode decomposition and lower-casing. */
const CONFUSABLES: Record<string, string> = {
  // Cyrillic
  "а": "a", "в": "b", "е": "e", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p", "с": "c", "т": "t", "у": "y", "х": "x", "і": "i", "ј": "j", "ѕ": "s",
  // Greek
  "α": "a", "β": "b", "ε": "e", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x",
  // Digits and symbols used as letters
  "0": "o", "1": "l", "3": "e", "5": "s", "$": "s", "@": "a", "|": "l", "!": "l",
  // l / I confusion and the stroke letters
  "ı": "i", "ł": "l", "ø": "o", "đ": "d",
};

/** Words that make two different companies look the same only because of a legal suffix. */
const SUFFIXES = new Set(["inc", "llc", "ltd", "limited", "co", "corp", "corporation", "company", "gmbh", "plc", "sa", "bv", "pty", "ag", "the"]);

/** Reduces a display name to a comparison "skeleton". Two names with the same skeleton are visually interchangeable. */
export function nameSkeleton(name: string): string {
  const folded = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // accents
    .toLowerCase()
    .replace(/[​-‏⁠﻿]/g, ""); // zero-width characters
  const words = folded.split(/[^\p{L}\p{N}$@|!]+/u).filter(Boolean);
  const kept = words.filter((w) => !SUFFIXES.has(w));
  const joined = (kept.length ? kept : words).join("");
  let out = "";
  for (const ch of joined) out += CONFUSABLES[ch] ?? ch;
  // "rn" reads as "m" in most sans-serif faces.
  return out.replace(/rn/g, "m").replace(/[^\p{L}\p{N}]/gu, "");
}

/** Levenshtein distance, stopping early once it must exceed `max`. */
function within(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j]! < rowMin) rowMin = cur[j]!;
    }
    if (rowMin > max) return false;
    prev = cur;
  }
  return prev[b.length]! <= max;
}

/** Names shorter than this are too short for "one typo apart" to mean anything. */
const MIN_FUZZY_LENGTH = 6;

/**
 * Other registered businesses whose names could be mistaken for `subject`'s. The subject itself is never returned.
 * `verified` is left false here; the caller fills it in for the few hits.
 */
export function findLookalikes(subject: DirectoryEntry, all: readonly DirectoryEntry[]): Omit<Lookalike, "verified">[] {
  const mine = nameSkeleton(subject.name);
  if (!mine) return [];
  const self = subject.account.toLowerCase();
  const out: Omit<Lookalike, "verified">[] = [];
  for (const e of all) {
    if (e.account.toLowerCase() === self) continue;
    const theirs = nameSkeleton(e.name);
    if (!theirs) continue;
    if (theirs === mine) out.push({ account: e.account, name: e.name, kind: "same" });
    else if (mine.length >= MIN_FUZZY_LENGTH && theirs.length >= MIN_FUZZY_LENGTH && within(mine, theirs, 1)) out.push({ account: e.account, name: e.name, kind: "similar" });
  }
  return out;
}

export type NameStatus =
  /** Verified, and no verified rival: the name can be trusted. */
  | "clear"
  /** No look-alike found, but nobody verified this business either: the name is only a claim. */
  | "unverified"
  /** The look-alike search could not finish. */
  | "unknown"
  /** Not verified, and a verified business has an almost identical name. */
  | "impersonation"
  /** Two or more verified businesses share the name. */
  | "shared-verified"
  /** Other businesses share the name and none is verified. */
  | "shared";

export interface NameAssessment {
  status: NameStatus;
  /** One plain-English sentence for people; shown on the public page, the Inbox and in the agent's log. */
  detail: string;
}

const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

/** True when a person or agent should stop and confirm the sender before paying. */
export const needsAttention = (s: NameStatus) => s === "unknown" || s === "impersonation" || s === "shared-verified" || s === "shared";

/** What the registry says about a sender's name: shared with others, verified or not. The single source of the wording. */
export function assessName(i: { name: string; verified: boolean; lookalikes?: readonly Lookalike[]; unknown?: boolean }): NameAssessment {
  const others = i.lookalikes ?? [];
  const verifiedOther = others.find((o) => o.verified);
  if (i.unknown) return { status: "unknown", detail: `Could not check whether another business uses a name similar to "${i.name}". Try again before paying.` };
  if (verifiedOther && !i.verified) {
    return { status: "impersonation", detail: `"${i.name}" is not verified, and a verified business with an almost identical name, "${verifiedOther.name}" (${short(verifiedOther.account)}), exists. This may be an impersonation. Do not pay unless the sender confirms this invoice by a channel you already trust.` };
  }
  if (verifiedOther) return { status: "shared-verified", detail: `"${i.name}" is verified, but so is "${verifiedOther.name}" (${short(verifiedOther.account)}). Check the address before you pay.` };
  if (others.length && !i.verified) {
    return { status: "shared", detail: `${others.length === 1 ? "Another registered business uses" : `${others.length} other registered businesses use`} a name almost identical to "${i.name}" (${others.map((o) => short(o.account)).join(", ")}), and none is verified. Confirm which one you mean before paying.` };
  }
  if (i.verified) return { status: "clear", detail: `"${i.name}" has been verified: it proved it controls its own domain.` };
  return { status: "unverified", detail: `"${i.name}" is not verified. Anyone can register any name, so confirm the sender by a channel you already trust.` };
}
