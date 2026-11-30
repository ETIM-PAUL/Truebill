import { describe, expect, it } from "vitest";
import type { CheckId, CheckResult, VerifyResult } from "truebill-verify";
import { classifyEnvelopeProblem, decide } from "../src/decide.js";
import { loadConfig } from "../src/config.js";

const mk = (failing: Partial<Record<CheckId, { inconclusive?: boolean }>>, context: VerifyResult["context"] = {}): VerifyResult => {
  const checks = ([1, 2, 3, 4, 5, 6] as CheckId[]).map((id): CheckResult => ({ id, title: `T${id}`, passed: !(id in failing), message: `m${id}`, ...(failing[id]?.inconclusive ? { inconclusive: true } : {}) }));
  return { verified: checks.every((c) => c.passed), checks, context };
};

describe("decide", () => {
  it("PAY only when all six pass", () => expect(decide(mk({})).action).toBe("PAY"));
  for (const id of [1, 2, 3, 5] as CheckId[]) {
    it(`REJECT when authenticity check ${id} really fails`, () => {
      const d = decide(mk({ [id]: {} }));
      expect(d.action).toBe("REJECT");
      expect(d.reasons[0]).toContain(`T${id}`);
    });
  }
  it("HOLD (retry), not REJECT, when a check only failed because the chain was unreadable", () => {
    expect(decide(mk({ 1: { inconclusive: true }, 2: { inconclusive: true }, 4: { inconclusive: true } })).action).toBe("HOLD");
    expect(decide(mk({ 3: { inconclusive: true }, 6: { inconclusive: true } })).action).toBe("HOLD");
  });
  it("a real authenticity failure wins over an inconclusive one", () => {
    expect(decide(mk({ 2: {}, 4: { inconclusive: true } })).action).toBe("REJECT");
  });
  it("HOLD for a pending payout change", () => expect(decide(mk({ 4: {} })).action).toBe("HOLD"));
  it("HOLD for disputed / over limit (check 6 without paid)", () => expect(decide(mk({ 6: {} }, { paid: false })).action).toBe("HOLD"));
  it("SKIP when the only problem is that it is already paid", () => expect(decide(mk({ 6: {} }, { paid: true })).action).toBe("SKIP"));
  it("an authenticity failure is never softened by a paid flag", () => expect(decide(mk({ 3: {}, 6: {} }, { paid: true })).action).toBe("REJECT"));
});

describe("classifyEnvelopeProblem", () => {
  it("transient fetch problems hold; integrity problems reject", () => {
    expect(classifyEnvelopeProblem("Could not reach the envelope store.")).toBe("HOLD");
    expect(classifyEnvelopeProblem("The envelope was not found (404).")).toBe("HOLD");
    expect(classifyEnvelopeProblem("The stored envelope does not match its address. It may have been tampered with.")).toBe("REJECT");
    expect(classifyEnvelopeProblem("could not decrypt the envelope (wrong key, wrong chain, or tampered)")).toBe("REJECT");
  });
});

describe("loadConfig", () => {
  const ok = { AGENT_PRIVATE_KEY: "0x" + "11".repeat(32), AGENT_MNEMONIC: "x", BUSINESS_REGISTRY: "0x" + "55".repeat(20), INVOICE_ANCHOR: "0x" + "66".repeat(20), STORE_ORIGINS: "https://store.example/, http://localhost:8787" };
  it("defaults to the QoreChain testnet and fUSD", () => {
    const c = loadConfig(ok);
    expect(c.chainId).toBe(9800);
    expect(c.token).toBe("0x97143B771D34ddb9130b807b135Ae675A5a963CA");
    expect(c.dryRun).toBe(false);
  });
  it("fails clearly on missing or malformed values", () => {
    expect(() => loadConfig({})).toThrow(/AGENT_PRIVATE_KEY/);
    expect(() => loadConfig({ ...ok, AGENT_PRIVATE_KEY: "0x12" })).toThrow(/64 hex/);
    expect(() => loadConfig({ ...ok, INVOICE_ANCHOR: "nope" })).toThrow(/INVOICE_ANCHOR/);
  });
  it("requires STORE_ORIGINS and normalises them to origins", () => {
    const { STORE_ORIGINS, ...rest } = ok;
    void STORE_ORIGINS;
    expect(() => loadConfig(rest)).toThrow(/STORE_ORIGINS/);
    expect(loadConfig(ok).storeOrigins).toEqual(["https://store.example", "http://localhost:8787"]);
    expect(() => loadConfig({ ...ok, STORE_ORIGINS: "not a url" })).toThrow(/not a URL/);
  });
  it("reads the optional cap and dry-run flag", () => {
    const c = loadConfig({ ...ok, MAX_TOTAL_UNITS: "1000000000", DRY_RUN: "1" });
    expect(c.maxTotalUnits).toBe(1_000_000_000n);
    expect(c.dryRun).toBe(true);
  });
});
