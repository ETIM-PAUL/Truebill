import { describe, expect, it } from "vitest";
import { scanLogs, scanRanges } from "./logScan";

describe("scanRanges", () => {
  it("covers [from, to] exactly once with windows no wider than the chunk", () => {
    const r = scanRanges(100n, 25_000n, 9_000n);
    expect(r[0]).toEqual({ from: 100n, to: 9_099n });
    expect(r.at(-1)!.to).toBe(25_000n);
    for (let i = 1; i < r.length; i++) expect(r[i]!.from).toBe(r[i - 1]!.to + 1n);
    expect(r.every((x) => x.to - x.from + 1n <= 9_000n)).toBe(true);
  });
  it("handles a single block, an empty range and a from beyond the head", () => {
    expect(scanRanges(5n, 5n)).toEqual([{ from: 5n, to: 5n }]);
    expect(scanRanges(10n, 9n)).toEqual([]);
    expect(scanRanges(0n, 8_999n)).toEqual([{ from: 0n, to: 8_999n }]);
    expect(() => scanRanges(0n, 10n, 0n)).toThrow();
  });
  it("every window stays inside the RPC's 10,000-block limit by default", () => {
    expect(scanRanges(0n, 500_000n).every((x) => x.to - x.from < 10_000n)).toBe(true);
  });
});

describe("scanLogs", () => {
  it("collects results from every window in order", async () => {
    const seen: [bigint, bigint][] = [];
    const out = await scanLogs(async () => 20_000n, 10_000n, async (r) => { seen.push([r.from, r.to]); return [Number(r.from)]; });
    expect(seen).toEqual([[10_000n, 18_999n], [19_000n, 20_000n]]);
    expect(out).toEqual([10_000, 19_000]);
  });
});
