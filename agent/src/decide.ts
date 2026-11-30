import type { VerifyResult } from "truebill-verify";
import { unitsOf, type Policy } from "./policy.js";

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
export interface PolicyContext {
  policy: Policy;
  /** Lowercase issuer address from the (verified) invoice. */
  issuer: string;
  totalUnits: bigint;
  /** Already paid out in the last 24 hours, in micro-units. */
  spentTodayUnits: bigint;
}

/** The human's limits, applied only to an invoice that already passed all six checks. */
function applyPolicy(result: VerifyResult, ctx: PolicyContext): Decision {
  const name = result.context.issuerName ?? ctx.issuer;
  if (ctx.policy.requireAllowlist && !ctx.policy.allowlist.includes(ctx.issuer.toLowerCase())) {
    return { action: "HOLD", reasons: [`${name} is a genuine registered sender, but it is not on your approved list. Approve the sender to let the agent pay it.`] };
  }
  const daily = unitsOf(ctx.policy.dailyCap);
  if (daily !== undefined && ctx.spentTodayUnits + ctx.totalUnits > daily) {
    return { action: "HOLD", reasons: [`Paying this would take today's total above your daily cap of ${ctx.policy.dailyCap}. It will be retried when earlier payments are more than 24 hours old, or raise the cap.`] };
  }
  return { action: "PAY", reasons: ["All six checks passed and it is within your limits."] };
}

export function decide(result: VerifyResult, ctx?: PolicyContext): Decision {
  if (result.verified) return ctx ? applyPolicy(result, ctx) : { action: "PAY", reasons: ["All six checks passed."] };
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
