import { assessName, type CheckResult, type VerifyResult } from "truebill-verify";

/** The six checks as ticks/crosses with a plain-English line each. Skipped checks (public view) show a dash. */
export function ChecksList({ checks }: { checks: CheckResult[] }) {
  return (
    <ul className="checks">
      {checks.map((c) => {
        const cls = c.skipped ? "skip" : c.passed ? "pass" : "fail";
        return (
          <li key={c.id} className={cls}>
            <span className="mark" aria-hidden>{c.skipped ? "–" : c.passed ? "✓" : "✕"}</span>
            <div>
              <b>{c.title}</b>
              <span className="sr-only">{c.skipped ? " not checked" : c.passed ? " passed" : " failed"}</span>
              <div className="hint">{c.message}</div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Warns when the sender's NAME is shared with other registered businesses or unverified. The six checks prove who
 * signed the invoice; they cannot tell a customer whether "Acme Supplies" at this address is the Acme they mean.
 */
export function NameNotice({ context }: { context: VerifyResult["context"] }) {
  if (!context.issuerName) return null;
  const a = assessName({ name: context.issuerName, verified: !!context.issuerVerified, lookalikes: context.lookalikes, unknown: context.lookalikesUnknown });
  if (a.status === "clear") return <div className="banner ok" data-testid="name-notice">✓ {a.detail}</div>;
  if (a.status === "unverified") return <div className="banner" data-testid="name-notice">{a.detail}</div>;
  return <div className={`banner ${a.status === "impersonation" ? "bad" : "warn"}`} role="alert" data-testid="name-notice"><b>{a.status === "impersonation" ? "Possible impersonation. " : "Check the sender. "}</b>{a.detail}</div>;
}
