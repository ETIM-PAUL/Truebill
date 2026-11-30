import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CheckId, CheckResult, VerifyResult } from "truebill-verify";
import { decide } from "../src/decide.js";
import { DEFAULT_POLICY, FilePolicy, MemoryPolicy, validatePolicy, type Policy } from "../src/policy.js";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const verified = (): VerifyResult => ({ verified: true, context: { issuerName: "Acme Supplies" }, checks: ([1, 2, 3, 4, 5, 6] as CheckId[]).map((id): CheckResult => ({ id, title: `T${id}`, passed: true, message: "ok" })) });
const ctx = (policy: Policy, o: { issuer?: string; total?: bigint; spent?: bigint } = {}) => ({ policy, issuer: o.issuer ?? A, totalUnits: o.total ?? 100_000_000n, spentTodayUnits: o.spent ?? 0n });

describe("validatePolicy", () => {
  it("normalises addresses, dedupes and canonicalises amounts", () => {
    const p = validatePolicy({ requireAllowlist: true, allowlist: [A.toUpperCase().replace("0X", "0x"), A], maxPerInvoice: "1000.50", dailyCap: "5000" });
    expect(p).toEqual({ requireAllowlist: true, allowlist: [A], maxPerInvoice: "1000.5", dailyCap: "5000" });
  });
  it("rejects bad input with plain messages", () => {
    expect(() => validatePolicy(null)).toThrow(/object/);
    expect(() => validatePolicy({ requireAllowlist: "yes", allowlist: [] })).toThrow(/true or false/);
    expect(() => validatePolicy({ requireAllowlist: false, allowlist: ["0x12"] })).toThrow(/full 0x address/);
    expect(() => validatePolicy({ requireAllowlist: false, allowlist: [], dailyCap: "-5" })).toThrow();
    expect(() => validatePolicy({ requireAllowlist: false, allowlist: [], maxPerInvoice: "0" })).toThrow(/more than zero/);
    expect(() => validatePolicy({ requireAllowlist: false, allowlist: [], payoutOverride: "0x1" })).toThrow(/Unknown policy field/);
  });
  it("empty amounts mean no limit", () => {
    expect(validatePolicy({ requireAllowlist: false, allowlist: [], maxPerInvoice: "", dailyCap: undefined })).toEqual({ requireAllowlist: false, allowlist: [] });
  });
});

describe("policy stores", () => {
  it("file store round-trips, and a missing or corrupt file means defaults", () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tb-pol-")), "policy.json");
    const s = new FilePolicy(f);
    expect(s.get()).toEqual(DEFAULT_POLICY);
    s.set({ requireAllowlist: true, allowlist: [A] });
    expect(new FilePolicy(f).get()).toEqual({ requireAllowlist: true, allowlist: [A] });
    fs.writeFileSync(f, "{nope");
    expect(s.get()).toEqual(DEFAULT_POLICY);
  });
  it("memory store validates on set", () => {
    expect(() => new MemoryPolicy().set({ requireAllowlist: true, allowlist: ["x"] })).toThrow();
  });
});

describe("decide with policy", () => {
  it("no allowlist requirement: verified invoices are paid", () => {
    expect(decide(verified(), ctx(DEFAULT_POLICY)).action).toBe("PAY");
  });
  it("allowlist required: a genuine but unlisted sender is HELD for approval, a listed one is paid", () => {
    const p: Policy = { requireAllowlist: true, allowlist: [A] };
    const held = decide(verified(), ctx(p, { issuer: B }));
    expect(held.action).toBe("HOLD");
    expect(held.reasons[0]).toMatch(/not on your approved list/);
    expect(decide(verified(), ctx(p, { issuer: A })).action).toBe("PAY");
    expect(decide(verified(), ctx(p, { issuer: A.toUpperCase().replace("0X", "0x") })).action).toBe("PAY");
  });
  it("daily cap: holds when today's total plus this invoice would exceed it, allows exactly at the cap", () => {
    const p: Policy = { requireAllowlist: false, allowlist: [], dailyCap: "500" };
    expect(decide(verified(), ctx(p, { total: 100_000_000n, spent: 400_000_001n })).action).toBe("HOLD");
    expect(decide(verified(), ctx(p, { total: 100_000_000n, spent: 400_000_000n })).action).toBe("PAY");
  });
  it("policy never turns a failed check into a payment", () => {
    const bad = verified();
    bad.verified = false;
    bad.checks[1] = { ...bad.checks[1]!, passed: false };
    expect(decide(bad, ctx({ requireAllowlist: false, allowlist: [A] })).action).toBe("REJECT");
  });
});
