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

describe("look-alike sender names", () => {
  const ISSUER = "0x" + "1".repeat(40);
  const NAMESAKE = "0x" + "2".repeat(40);
  const policy = (allowlist: string[] = []) => ({ policy: { requireAllowlist: false, allowlist }, issuer: ISSUER, totalUnits: 1n, spentTodayUnits: 0n });
  const other = (verified: boolean) => ({ account: NAMESAKE, name: "Acme Supplies", kind: "same" as const, verified });
  const ctxOf = (c: VerifyResult["context"]) => mk({}, { issuerName: "Acme Supplies", ...c });

  it("a properly signed invoice from an unverified namesake of a verified business is HELD, not paid", () => {
    const d = decide(ctxOf({ issuerVerified: false, lookalikes: [other(true)] }), policy());
    expect(d.action).toBe("HOLD");
    expect(d.reasons[0]).toMatch(/impersonation/);
  });
  it("HOLDs when namesakes exist and nobody is verified", () => {
    expect(decide(ctxOf({ issuerVerified: false, lookalikes: [other(false)] }), policy()).action).toBe("HOLD");
  });
  it("the verified business is paid even when copycats exist", () => {
    expect(decide(ctxOf({ issuerVerified: true, lookalikes: [other(false)] }), policy()).action).toBe("PAY");
  });
  it("two verified namesakes are HELD", () => {
    expect(decide(ctxOf({ issuerVerified: true, lookalikes: [other(true)] }), policy()).action).toBe("HOLD");
  });
  it("an address the human approved is paid despite a namesake", () => {
    expect(decide(ctxOf({ issuerVerified: false, lookalikes: [other(true)] }), policy([ISSUER])).action).toBe("PAY");
  });
  it("a namesake of an approved sender is HELD even if the namesake is verified-looking, with a clear reason", () => {
    const d = decide(ctxOf({ issuerVerified: true, lookalikes: [other(false)] }), policy([NAMESAKE]));
    expect(d.action).toBe("HOLD");
    expect(d.reasons[0]).toMatch(/sender you approved/);
  });
  it("an unfinished look-alike search is retried, never read as 'none found'", () => {
    const d = decide(ctxOf({ lookalikesUnknown: true }), policy());
    expect(d.action).toBe("HOLD");
    expect(d.reasons[0]).toMatch(/retried|Try again/);
  });
  it("no look-alike information (older reader) changes nothing", () => {
    expect(decide(ctxOf({}), policy()).action).toBe("PAY");
    expect(decide(ctxOf({ lookalikes: [] }), policy()).action).toBe("PAY");
  });
  it("never softens a real failure", () => {
    expect(decide(mk({ 2: {} }, { issuerName: "Acme Supplies", lookalikes: [other(true)] }), policy()).action).toBe("REJECT");
  });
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
