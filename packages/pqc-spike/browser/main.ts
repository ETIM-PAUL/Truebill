import { runSpike } from "../src/spike";
const out = document.getElementById("out")!;
try {
  const t0 = performance.now();
  const report = runSpike();
  (window as unknown as { __SPIKE__: unknown }).__SPIKE__ = { ok: true, report, ms: performance.now() - t0 };
  out.textContent = JSON.stringify(report, null, 2);
} catch (e) {
  (window as unknown as { __SPIKE__: unknown }).__SPIKE__ = { ok: false, error: String(e) };
  out.textContent = String(e);
}
