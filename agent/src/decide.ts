import type { VerifyResult } from "truebill-verify";

export type Action = "PAY" | "HOLD" | "REJECT" | "SKIP";

export interface Decision {
  action: Action;
  /** Plain-English reasons, one per failing check (or the single success/skip reason). */
  reasons: string[];
}

/** Checks that decide whether an invoice is genuine and addressed to us. A real failure here is final. */
const AUTHENTICITY = new Set([1, 2, 3, 5]);

/**
 * Turns the six check results into a decision. Pure code: this is the ONLY thing that can lead to a payment,
 * and the LLM layer (Phase 14) may explain it but never changes it.
 *
 *  PAY     all six pass.
 *  REJECT  a genuine-ness check (1,2,3,5) failed with a real verdict: not from the registered sender,
 *          signature wrong, differs from the on-chain record, or not addressed to us. Final.
 *  HOLD    could be fine later or needs a human: chain unreadable (retry), payout change pending (retry until
 *          final), disputed, over the limit.
 *  SKIP    nothing to do: already paid.
 */
export function decide(result: VerifyResult): Decision {
  if (result.verified) return { action: "PAY", reasons: ["All six checks passed."] };
  const failed = result.checks.filter((c) => !c.passed);

  const real = failed.filter((c) => !c.inconclusive && AUTHENTICITY.has(c.id));
  if (real.length) return { action: "REJECT", reasons: real.map((c) => `${c.title}: ${c.message}`) };

  if (failed.some((c) => c.inconclusive)) {
    return { action: "HOLD", reasons: failed.filter((c) => c.inconclusive).map((c) => `${c.title}: ${c.message}`) };
  }
  if (failed.length === 1 && failed[0]!.id === 6 && result.context.paid) {
    return { action: "SKIP", reasons: ["Already paid."] };
  }
  return { action: "HOLD", reasons: failed.map((c) => `${c.title}: ${c.message}`) };
}

/** Envelope download/decrypt problems: transient ones are retried, integrity ones are final. */
export function classifyEnvelopeProblem(message: string): "HOLD" | "REJECT" {
  return /could not reach|not found \(|timed out|ECONN|fetch failed/i.test(message) ? "HOLD" : "REJECT";
}
