import { describe, expect, it } from "vitest";
import { buildInvoice, draftTotal, invoiceIdBytes32, suggestInvoiceId, totalToUnits, utcNow } from "./invoiceFlow";
import { getEnvelope, putEnvelope, sha256Hex } from "./store";

const ISSUER = "0x1111111111111111111111111111111111111111";
const CUSTOMER = "0x2222222222222222222222222222222222222222";
const base = {
  invoiceId: "INV-2026-1001",
  customer: CUSTOMER,
  dueDate: "2026-12-20",
  memo: "Milestone 1",
  lines: [{ description: "Logo design", qty: "1", unitPrice: "450.00" }, { description: "Icons", qty: "3", unitPrice: "19.99" }],
};
const NOW = new Date("2026-11-26T10:00:00.123Z");

describe("buildInvoice", () => {
  it("builds a valid v1 invoice with exact 6-dp totals and no payout field", () => {
    const inv = buildInvoice(base, ISSUER, NOW);
    expect(inv.total).toBe("509.97");
    expect(inv.currency).toBe("fUSD");
    expect(inv.issuedAt).toBe("2026-11-26T10:00:00Z");
    expect(inv.dueAt).toBe("2026-12-20T23:59:59Z");
    expect(inv.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(Object.keys(inv)).not.toContain("payout");
    expect(totalToUnits(inv)).toBe(509_970_000n);
  });

  it("omits memo when blank", () => {
    expect("memo" in buildInvoice({ ...base, memo: "  " }, ISSUER, NOW)).toBe(false);
  });

  it("uses a fresh nonce each time", () => {
    expect(buildInvoice(base, ISSUER, NOW).nonce).not.toBe(buildInvoice(base, ISSUER, NOW).nonce);
  });

  it("rejects bad customer, past due date, bad lines", () => {
    expect(() => buildInvoice({ ...base, customer: "bob" }, ISSUER, NOW)).toThrow(/customer/);
    expect(() => buildInvoice({ ...base, dueDate: "2026-11-01" }, ISSUER, NOW)).toThrow(/dueAt/);
    expect(() => buildInvoice({ ...base, dueDate: "2026-02-31" }, ISSUER, NOW)).toThrow();
    expect(() => buildInvoice({ ...base, lines: [{ description: "x", qty: "0", unitPrice: "1" }] }, ISSUER, NOW)).toThrow();
    expect(() => buildInvoice({ ...base, lines: [{ description: "x", qty: "1", unitPrice: "1.1234567" }] }, ISSUER, NOW)).toThrow();
    expect(() => buildInvoice({ ...base, lines: [{ description: "", qty: "1", unitPrice: "1" }] }, ISSUER, NOW)).toThrow();
  });
});

describe("helpers", () => {
  it("draftTotal is null until every line is valid", () => {
    expect(draftTotal([{ description: "a", qty: "", unitPrice: "1" }])).toBeNull();
    expect(draftTotal([{ description: "a", qty: "2", unitPrice: "abc" }])).toBeNull();
    expect(draftTotal([{ description: "a", qty: "2", unitPrice: "0.5" }])).toBe(1_000_000n);
  });
  it("on-chain id is stable keccak of the invoice id", () => {
    expect(invoiceIdBytes32("INV-1")).toBe(invoiceIdBytes32("INV-1"));
    expect(invoiceIdBytes32("INV-1")).not.toBe(invoiceIdBytes32("INV-2"));
    expect(invoiceIdBytes32("INV-1")).toMatch(/^0x[0-9a-f]{64}$/);
  });
  it("suggests ids and timestamps in the expected shape", () => {
    expect(suggestInvoiceId(NOW, 1234)).toBe("INV-2026-1234");
    expect(utcNow(NOW)).toBe("2026-11-26T10:00:00Z");
  });
});

describe("store client", () => {
  const bytes = new Uint8Array([5, 6, 7]);
  it("puts to the content address and returns the URI", async () => {
    const h = await sha256Hex(bytes);
    let seen = "";
    const f = (async (u: string, init?: RequestInit) => { seen = `${init?.method} ${u}`; return new Response("stored", { status: 201 }); }) as unknown as typeof fetch;
    expect(await putEnvelope("http://s/", bytes, f)).toBe(`http://s/e/${h}`);
    expect(seen).toBe(`PUT http://s/e/${h}`);
  });
  it("explains upload failures", async () => {
    await expect(putEnvelope("http://s", bytes, (async () => { throw new Error("x"); }) as unknown as typeof fetch)).rejects.toThrow(/Could not reach/);
    await expect(putEnvelope("http://s", bytes, (async () => new Response("no", { status: 500 })) as unknown as typeof fetch)).rejects.toThrow(/refused/);
  });
  it("getEnvelope verifies the hash", async () => {
    const h = await sha256Hex(bytes);
    const good = (async () => new Response(bytes)) as unknown as typeof fetch;
    expect(await getEnvelope(`http://s/e/${h}`, good)).toEqual(bytes);
    const tampered = (async () => new Response(new Uint8Array([5, 6, 8]))) as unknown as typeof fetch;
    await expect(getEnvelope(`http://s/e/${h}`, tampered)).rejects.toThrow(/tampered/);
    await expect(getEnvelope("http://s/other", good)).rejects.toThrow(/Unrecognised/);
  });
});
