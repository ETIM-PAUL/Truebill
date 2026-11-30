import type { CheckResult } from "truebill-verify";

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
