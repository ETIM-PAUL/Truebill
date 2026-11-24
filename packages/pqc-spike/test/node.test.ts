import { describe, expect, it } from "vitest";
import { runSpike, canonicalize, invoiceHash } from "../src/spike";

describe("PQC spike (Node)", () => {
  const r = runSpike();
  it("ML-DSA-87 sizes match the chain's", () => {
    expect(r.pubKeyBytes).toBe(2592);
    expect(r.sigBytes).toBe(4627);
  });
  it("ML-DSA-87 sign/verify, rejects tamper and wrong key", () => {
    expect(r.signatureOk).toBe(true);
    expect(r.tamperedSignatureRejected).toBe(true);
    expect(r.wrongKeyRejected).toBe(true);
  });
  it("ML-KEM-1024 raw round trip and sizes", () => {
    expect(r.kemRawRoundTrip).toBe(true);
    expect(r.kemPubKeyBytes).toBe(1568);
    expect(r.kemCtBytes).toBe(1568);
  });
  it("customer and issuer open the envelope; a third party cannot; tamper detected", () => {
    expect(r.customerOpened).toBe(true);
    expect(r.issuerOpened).toBe(true);
    expect(r.thirdPartyRejected).toBe(true);
    expect(r.tamperedEnvelopeRejected).toBe(true);
  });
  it("canonical JSON is key-order independent", () => {
    const a = { b: 1, a: { d: [1, { z: 1, y: 2 }], c: "x" } };
    const b = { a: { c: "x", d: [1, { y: 2, z: 1 }] }, b: 1 };
    expect(canonicalize(a)).toEqual(canonicalize(b));
    expect(invoiceHash(a)).toEqual(invoiceHash(b));
    expect(invoiceHash(a)).toHaveLength(32);
  });
});
