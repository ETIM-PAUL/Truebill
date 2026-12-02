import fs from "node:fs";
import path from "node:path";
import type { Action } from "./decide.js";

export interface DecisionEntry {
  ts: string;
  key: string;
  invoiceId?: string;
  /** Envelope address (set when the invoice itself could not be read). */
  uri?: string;
  issuer?: string;
  issuerName?: string;
  total?: string;
  currency?: string;
  action: Action;
  reasons: string[];
  /** The six check results behind the decision (absent when the invoice could not be opened). */
  checks?: { id: number; title: string; passed: boolean; message: string; skipped?: boolean }[];
  txHash?: string;
  /** How the payment was sent: "pq" = native-lane transaction carrying a post-quantum (ML-DSA-87) signature; "evm" = classical EVM transaction. */
  lane?: "pq" | "evm";
  dryRun?: boolean;
  /** Plain-English summary. The decision above is made by code; this only describes it. */
  explanation?: { text: string; source: "llm" | "template" };
}

export interface DecisionLog {
  append(entry: DecisionEntry): void;
}

/** One JSON object per line; Phase 14's dashboard reads this file. */
export class JsonlLog implements DecisionLog {
  constructor(private file: string, private echo: (line: string) => void = console.log) {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  }
  append(entry: DecisionEntry): void {
    fs.appendFileSync(this.file, JSON.stringify(entry) + "\n");
    const who = entry.issuerName ? (entry.action === "REJECT" ? `a sender claiming to be ${entry.issuerName}` : entry.issuerName) : entry.issuer ?? "unknown sender";
    this.echo(`[${entry.ts}] ${entry.action} ${entry.invoiceId ?? entry.key} from ${who} ${entry.total ? entry.total + " " + (entry.currency ?? "") : ""}: ${entry.explanation?.text ?? entry.reasons.join(" | ")}${entry.txHash ? ` (tx ${entry.txHash})` : ""}`);
  }
}

export class MemoryLog implements DecisionLog {
  entries: DecisionEntry[] = [];
  append(entry: DecisionEntry): void {
    this.entries.push(entry);
  }
}
