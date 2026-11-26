import { describe, expect, it } from "vitest";
import { mldsa87 } from "@qorechain/pqc";
import {
  bytesEqual, deriveBusinessKeys, generateBusinessMnemonic, isValidMnemonic, openInvoice, sealInvoice,
  toHex, type Invoice,
} from "../src/index";

const FIXED = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";

describe("business keys from a mnemonic", () => {
  it("generates valid 24-word phrases, all different", () => {
    const a = generateBusinessMnemonic(), b = generateBusinessMnemonic();
    expect(a.split(" ")).toHaveLength(24);
    expect(isValidMnemonic(a)).toBe(true);
    expect(a).not.toBe(b);
  });
  it("is deterministic: the same phrase restores the same keys", () => {
    const x = deriveBusinessKeys(FIXED), y = deriveBusinessKeys(FIXED);
    expect(bytesEqual(x.signing.publicKey, y.signing.publicKey)).toBe(true);
    expect(bytesEqual(x.seal.mlkemPublicKey, y.seal.mlkemPublicKey)).toBe(true);
    expect(x.signing.publicKey).toHaveLength(2592);
    expect(x.seal.mlkemPublicKey).toHaveLength(1568);
  });
  it("tolerates case and extra whitespace when importing", () => {
    const x = deriveBusinessKeys(FIXED), y = deriveBusinessKeys("  " + FIXED.toUpperCase().replace(/ /g, "  ") + "\n");
    expect(toHex(x.signing.publicKey)).toBe(toHex(y.signing.publicKey));
  });
  it("rotating the KEM index changes the encryption key but NOT the signing key", () => {
    const k0 = deriveBusinessKeys(FIXED, 0), k1 = deriveBusinessKeys(FIXED, 1);
    expect(bytesEqual(k0.signing.publicKey, k1.signing.publicKey)).toBe(true);
    expect(bytesEqual(k0.seal.mlkemPublicKey, k1.seal.mlkemPublicKey)).toBe(false);
  });
  it("signing and encryption keys are independent", () => {
    const k = deriveBusinessKeys(FIXED);
    expect(toHex(k.signing.publicKey).includes(toHex(k.seal.mlkemPublicKey.slice(0, 32)))).toBe(false);
  });
  it("signing key really signs and verifies", () => {
    const k = deriveBusinessKeys(FIXED), msg = new Uint8Array(32).fill(9);
    expect(mldsa87.verify(k.signing.publicKey, msg, mldsa87.sign(k.signing.secretKey, msg))).toBe(true);
  });
  it("rejects bad phrases: wrong checksum, wrong length, garbage, bad index", () => {
    const bad = FIXED.replace(/art$/, "abandon");
    expect(isValidMnemonic(bad)).toBe(false);
    expect(() => deriveBusinessKeys(bad)).toThrow();
    expect(() => deriveBusinessKeys("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about")).toThrow(/24 words/);
    expect(() => deriveBusinessKeys("hello world")).toThrow();
    expect(() => deriveBusinessKeys(FIXED, -1)).toThrow();
    expect(() => deriveBusinessKeys(FIXED, 1.5)).toThrow();
  });
  it("derived keys work end to end with the envelope", () => {
    const issuer = deriveBusinessKeys(FIXED), customer = deriveBusinessKeys(generateBusinessMnemonic());
    const invoice: Invoice = {
      version: "truebill/1", invoiceId: "I-1", issuer: "0x1111111111111111111111111111111111111111",
      customer: "0x2222222222222222222222222222222222222222", issuedAt: "2026-11-28T10:00:00Z", dueAt: "2026-12-12T00:00:00Z",
      currency: "fUSD", lines: [{ description: "x", qty: 1, unitPrice: "1" }], total: "1", nonce: "00".repeat(16),
    };
    const s = sealInvoice({ invoice, issuerSigningKey: issuer.signing.secretKey, recipients: [{ mlkemPublicKey: customer.seal.mlkemPublicKey }] });
    expect(openInvoice({ envelope: s.envelope, keys: customer.seal }).invoice).toEqual(invoice);
  });
});
