/**
 * truebill-verify: the six invoice checks, shared by the web app and the agent.
 * Implemented in Phase 12. Types are fixed here so both callers can build against them.
 */
export type CheckId = 1 | 2 | 3 | 4 | 5 | 6;

export interface CheckResult {
  id: CheckId;
  passed: boolean;
  /** Plain-English explanation, shown to humans and logged by the agent. */
  message: string;
}

export interface VerifyResult {
  verified: boolean;
  checks: CheckResult[];
}
