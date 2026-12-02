import { describe, expect, it } from "vitest";
import { deriveBusinessKeys, generateBusinessMnemonic, newNonce, sealInvoice, toHex, type Invoice } from "truebill-envelope";
import { encodeAbiParameters, keccak256, stringToBytes } from "viem";
import { buildInvoiceFile, lookupPublic, parseInvoiceFile, parseLookup, publicVerdict, type PublicRecord } from "./publicVerify";

const ISSUER = "0x1111111111111111111111111111111111111111";
const CUSTOMER = "0x2222222222222222222222222222222222222222";
const keys = deriveBusinessKeys(generateBusinessMnemonic());
const invoice: Invoice = { version: "truebill/1", invoiceId: "INV-1", issuer: ISSUER, customer: CUSTOMER, issuedAt: "2026-11-26T10:00:00Z", dueAt: "2026-12-20T23:59:59Z", currency: "fUSD", lines: [{ description: "Logo", qty: 1, unitPrice: "450" }], total: "450", nonce: newNonce() };
const sig = sealInvoice({ invoice, issuerSigningKey: keys.signing.secretKey, recipients: [{ mlkemPublicKey: keys.seal.mlkemPublicKey }] }).signature;

describe("invoice files", () => {
  it("round-trips what the Inbox exports", () => {
    const f = JSON.stringify(buildInvoiceFile(invoice, sig));
    const p = parseInvoiceFile(f);
    expect(p.invoice).toEqual(invoice);
    expect(toHex(p.signature)).toBe(toHex(sig));
  });
  it("refuses anything else with a plain message", () => {
    expect(() => parseInvoiceFile("not json")).toThrow(/not valid JSON/);
    expect(() => parseInvoiceFile("{}")).toThrow(/not a TrueBill invoice file/);
    expect(() => parseInvoiceFile(JSON.stringify({ format: "truebill-envelope/1", invoice: { ...invoice, payout: "0x9" }, signature: toHex(sig) }))).toThrow(/not valid/);
    expect(() => parseInvoiceFile(JSON.stringify({ format: "truebill-envelope/1", invoice, signature: "zz" }))).toThrow(/hex/);
    expect(() => parseInvoiceFile(JSON.stringify({ format: "truebill-envelope/1", invoice, signature: "00" }))).toThrow(/wrong length/);
    expect(() => parseInvoiceFile("x".repeat(300_000))).toThrow(/too large/);
  });
  it("an invoice smuggling a payout field is rejected by the schema", () => {
    expect(() => parseInvoiceFile(JSON.stringify({ format: "truebill-envelope/1", invoice: { ...invoice, payout: "0x" + "9".repeat(40) }, signature: toHex(sig) }))).toThrow(/payout/);
  });
});

describe("parseLookup", () => {
  it("accepts a key, or an issuer plus id", () => {
    const k = "0x" + "ab".repeat(32);
    expect(parseLookup(`  ${k.toUpperCase().replace("0X", "0x")} `, "")).toEqual({ kind: "key", key: k });
    expect(parseLookup(ISSUER, " INV-9 ")).toEqual({ kind: "issuerAndId", issuer: ISSUER, invoiceId: "INV-9" });
  });
  it("explains bad input", () => {
    expect(() => parseLookup(ISSUER, "")).toThrow(/invoice ID/);
    expect(() => parseLookup("hello", "")).toThrow(/Paste an invoice key/);
    expect(() => parseLookup("0x12", "")).toThrow();
  });
});

const rec = (o: Partial<PublicRecord> = {}): PublicRecord => ({ key: ("0x" + "11".repeat(32)) as never, issuer: ISSUER, issuerName: "Acme Supplies", issuerVerified: false, pendingPayoutChange: false, customer: CUSTOMER, amount: 450_000_000n, anchoredAt: 1_700_000_000, paidVia: "none", disputed: false, ...o });

describe("publicVerdict and look-alike names", () => {
  const other = (verified: boolean) => ({ account: "0x" + "9".repeat(40), name: "Acme Supplies", kind: "same" as const, verified });
  it("an unverified namesake of a verified business is red", () => {
    expect(publicVerdict(rec({ lookalikes: [other(true)] }))).toMatchObject({ tone: "red", headline: "Possible impersonation" });
  });
  it("the verified business stays green and says so", () => {
    const v = publicVerdict(rec({ issuerVerified: true, lookalikes: [other(false)] }));
    expect(v).toMatchObject({ tone: "green", headline: "Recorded by Acme Supplies" });
    expect(v.detail).toMatch(/has been verified/);
  });
  it("a shared name with nobody verified is amber", () => {
    expect(publicVerdict(rec({ lookalikes: [other(false)] }))).toMatchObject({ tone: "amber", headline: "Name shared, nobody verified" });
  });
  it("an unfinished search is amber, not green", () => {
    expect(publicVerdict(rec({ lookalikesUnknown: true }))).toMatchObject({ tone: "amber", headline: "Sender's name not confirmed" });
  });
  it("an unverified, unique sender stays green but says the name is only a claim", () => {
    const v = publicVerdict(rec({ lookalikes: [] }));
    expect(v.tone).toBe("green");
    expect(v.detail).toMatch(/not verified/);
  });
  it("paid, disputed and pending-payout verdicts still win over name doubts", () => {
    expect(publicVerdict(rec({ paidVia: "contract", lookalikes: [other(true)] })).headline).toBe("Paid");
    expect(publicVerdict(rec({ disputed: true, lookalikes: [other(true)] })).headline).toBe("Disputed");
    expect(publicVerdict(rec({ pendingPayoutChange: true, lookalikes: [other(true)] })).headline).toBe("Payout change pending");
  });
});

describe("publicVerdict", () => {
  it("never claims more than the chain shows", () => {
    expect(publicVerdict(rec())).toMatchObject({ tone: "green", headline: "Recorded by Acme Supplies" });
    expect(publicVerdict(rec()).detail).toMatch(/does not show what the invoice says/);
    expect(publicVerdict(null)).toMatchObject({ tone: "red", headline: "No such invoice" });
    expect(publicVerdict(rec({ issuerName: "" })).tone).toBe("red");
    expect(publicVerdict(rec({ pendingPayoutChange: true }))).toMatchObject({ tone: "amber", headline: "Payout change pending" });
    expect(publicVerdict(rec({ disputed: true })).tone).toBe("red");
    expect(publicVerdict(rec({ paidVia: "contract" })).tone).toBe("grey");
    expect(publicVerdict(rec({ paidVia: "declared" })).detail).toMatch(/claim, not proof/);
  });
  it("a pending payout change outranks 'recorded' but a dispute outranks both", () => {
    expect(publicVerdict(rec({ disputed: true, pendingPayoutChange: true })).headline).toBe("Disputed");
  });
});

describe("lookupPublic", () => {
  const idHash = keccak256(stringToBytes("INV-1"));
  const key = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [ISSUER, idHash]));
  const client = (anchored: boolean) => ({
    readContract: async ({ functionName, args }: { functionName: string; args: unknown[] }) => {
      if (functionName === "invoiceKey") return key;
      if (functionName === "getInvoice") return args[0] === key && anchored ? { issuer: ISSUER, customer: CUSTOMER, amount: 450_000_000n, anchoredAt: 5n, paidVia: 1, disputed: false } : { issuer: "0x0", customer: "0x0", amount: 0n, anchoredAt: 0n, paidVia: 0, disputed: false };
      if (functionName === "getBusiness") return [{ name: "Acme Supplies" }, true, true, false];
      throw new Error("unexpected " + functionName);
    },
  });
  it("finds by key and by issuer+id, and reports public facts only", async () => {
    const a = await lookupPublic(client(true), "0x5555555555555555555555555555555555555555", "0x6666666666666666666666666666666666666666", { kind: "key", key });
    const b = await lookupPublic(client(true), "0x5555555555555555555555555555555555555555", "0x6666666666666666666666666666666666666666", { kind: "issuerAndId", issuer: ISSUER, invoiceId: "INV-1" });
    expect(a).toEqual(b);
    expect(a).toMatchObject({ issuerName: "Acme Supplies", issuerVerified: true, paidVia: "contract", amount: 450_000_000n });
    expect(Object.keys(a!)).not.toContain("lines");
  });
  it("null when nothing was recorded", async () => {
    expect(await lookupPublic(client(false), "0x5555555555555555555555555555555555555555", "0x6666666666666666666666666666666666666666", { kind: "key", key })).toBeNull();
  });
});
