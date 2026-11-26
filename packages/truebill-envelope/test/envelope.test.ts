import { describe, expect, it } from "vitest";
import { mldsa87 } from "@qorechain/pqc";
import {
  EnvelopeError, MAX_ENVELOPE_RECIPIENTS, bytesEqual, canonicalize, fromHex, generateSealKeys, invoiceHash,
  matchesAnchor, newNonce, openInvoice, parseAmount, formatAmount, sealInvoice, toHex, validateInvoice,
  verifyInvoiceSignature, type Invoice, type SealKeyPair,
} from "../src/index";

const ISSUER_ADDR = "0x1111111111111111111111111111111111111111";
const CUSTOMER_ADDR = "0x2222222222222222222222222222222222222222";

const makeInvoice = (over: Partial<Invoice> = {}): Invoice => ({
  version: "truebill/1",
  invoiceId: "INV-2026-0042",
  issuer: ISSUER_ADDR,
  customer: CUSTOMER_ADDR,
  issuedAt: "2026-11-28T10:00:00Z",
  dueAt: "2026-12-12T00:00:00Z",
  currency: "fUSD",
  lines: [{ description: "Logo design", qty: 1, unitPrice: "450.00" }],
  total: "450.00",
  memo: "Milestone 1",
  nonce: "00112233445566778899aabbccddeeff",
  ...over,
});

const code = (fn: () => unknown): string | undefined => {
  try { fn(); return undefined; } catch (e) { return e instanceof EnvelopeError ? e.code : `OTHER:${String(e)}`; }
};

function world() {
  const issuerSig = mldsa87.keygen();
  const customer = generateSealKeys();
  const issuerKem = generateSealKeys();
  const stranger = generateSealKeys();
  const invoice = makeInvoice();
  const sealed = sealInvoice({
    invoice,
    issuerSigningKey: issuerSig.secretKey,
    recipients: [customer, issuerKem].map((k) => ({ mlkemPublicKey: k.mlkemPublicKey })),
  });
  return { issuerSig, customer, issuerKem, stranger, invoice, sealed };
}

describe("seal / open (Phase 6 done-when)", () => {
  const w = world();

  it("customer opens and gets the exact invoice back", () => {
    const o = openInvoice({ envelope: w.sealed.envelope, keys: w.customer });
    expect(o.invoice).toEqual(w.invoice);
    expect(bytesEqual(o.invoiceHash, w.sealed.invoiceHash)).toBe(true);
    expect(bytesEqual(o.signature, w.sealed.signature)).toBe(true);
  });

  it("issuer's own copy opens too", () => {
    const o = openInvoice({ envelope: w.sealed.envelope, keys: w.issuerKem });
    expect(o.invoice).toEqual(w.invoice);
  });

  it("a third party cannot open it", () => {
    expect(code(() => openInvoice({ envelope: w.sealed.envelope, keys: w.stranger }))).toBe("NOT_A_RECIPIENT");
  });

  it("the envelope leaks no plaintext (names, amounts, addresses, memo)", () => {
    const text = new TextDecoder("latin1").decode(w.sealed.envelope);
    for (const needle of ["Logo design", "450", "Milestone", "INV-2026", "1111111111", "truebill", "signature"]) {
      expect(text.includes(needle), needle).toBe(false);
    }
  });

  it("signature verifies under the issuer's key and fails under any other", () => {
    const o = openInvoice({ envelope: w.sealed.envelope, keys: w.customer });
    expect(verifyInvoiceSignature({ invoiceHash: o.invoiceHash, signature: o.signature, issuerPublicKey: w.issuerSig.publicKey })).toBe(true);
    const other = mldsa87.keygen();
    expect(verifyInvoiceSignature({ invoiceHash: o.invoiceHash, signature: o.signature, issuerPublicKey: other.publicKey })).toBe(false);
  });

  it("anchor comparison (check 3 primitive)", () => {
    expect(matchesAnchor(w.sealed.invoiceHash, invoiceHash(w.invoice))).toBe(true);
    const tweaked = invoiceHash(makeInvoice({ total: "450.00", memo: "Milestone 2" }));
    expect(matchesAnchor(w.sealed.invoiceHash, tweaked)).toBe(false);
  });

  it("scammer invoice: opens fine for the customer but fails the signature check against the REAL issuer key", () => {
    const scammerSig = mldsa87.keygen();
    const evil = sealInvoice({
      invoice: makeInvoice({ memo: "Please note our new bank details" }), // same look, same issuer address
      issuerSigningKey: scammerSig.secretKey,
      recipients: [{ mlkemPublicKey: w.customer.mlkemPublicKey }],
    });
    const o = openInvoice({ envelope: evil.envelope, keys: w.customer });
    expect(verifyInvoiceSignature({ invoiceHash: o.invoiceHash, signature: o.signature, issuerPublicKey: w.issuerSig.publicKey })).toBe(false);
    expect(matchesAnchor(o.invoiceHash, w.sealed.invoiceHash)).toBe(false); // and it is not the anchored hash either
  });

  it("any tampering with the envelope is detected", () => {
    for (const pos of [0, 5, 60, 500, w.sealed.envelope.length - 1]) {
      const t = w.sealed.envelope.slice();
      t[pos] = (t[pos] ?? 0) ^ 1;
      const c = code(() => openInvoice({ envelope: t, keys: w.customer }));
      expect(c, `byte ${pos}`).toBeDefined();
      expect(c!.startsWith("OTHER:"), `byte ${pos}: ${c}`).toBe(false);
    }
  });

  it("truncated / empty / garbage envelopes fail cleanly", () => {
    for (const bad of [new Uint8Array(0), w.sealed.envelope.slice(0, 100), new Uint8Array(5000).fill(7)]) {
      const c = code(() => openInvoice({ envelope: bad, keys: w.customer }));
      expect(c).toBeDefined();
      expect(c!.startsWith("OTHER:"), String(c)).toBe(false);
    }
  });

  it("a different chain id cannot open it (keys are bound to the chain)", () => {
    expect(code(() => openInvoice({ envelope: w.sealed.envelope, keys: w.customer, chainId: "qorechain-vladi" }))).toBeDefined();
  });

  it("two seals of the same invoice differ (fresh randomness) but share one hash", () => {
    const again = sealInvoice({
      invoice: w.invoice, issuerSigningKey: w.issuerSig.secretKey,
      recipients: [{ mlkemPublicKey: w.customer.mlkemPublicKey }],
    });
    expect(bytesEqual(again.envelope, w.sealed.envelope)).toBe(false);
    expect(bytesEqual(again.invoiceHash, w.sealed.invoiceHash)).toBe(true);
  });
});

describe("recipient and key handling", () => {
  it("rejects zero recipients and too many", () => {
    const { issuerSig, invoice } = world();
    expect(code(() => sealInvoice({ invoice, issuerSigningKey: issuerSig.secretKey, recipients: [] }))).toBe("NO_RECIPIENTS");
    const many = Array.from({ length: MAX_ENVELOPE_RECIPIENTS + 1 }, () => ({ mlkemPublicKey: generateSealKeys().mlkemPublicKey }));
    expect(code(() => sealInvoice({ invoice, issuerSigningKey: issuerSig.secretKey, recipients: many }))).toBe("NO_RECIPIENTS");
  });
  it("rejects an invalid ML-KEM public key (wrong length, all zero)", () => {
    const { issuerSig, invoice } = world();
    for (const k of [new Uint8Array(10), new Uint8Array(1568)]) {
      expect(code(() => sealInvoice({ invoice, issuerSigningKey: issuerSig.secretKey, recipients: [{ mlkemPublicKey: k }] }))).toBe("INVALID_KEY");
    }
  });
  it("rejects a bad signing key", () => {
    const { invoice, customer } = world();
    expect(code(() => sealInvoice({ invoice, issuerSigningKey: new Uint8Array(10), recipients: [{ mlkemPublicKey: customer.mlkemPublicKey }] }))).toBe("INVALID_KEY");
  });
  it("supports 8 recipients, each can open", () => {
    const { issuerSig, invoice } = world();
    const ks: SealKeyPair[] = Array.from({ length: MAX_ENVELOPE_RECIPIENTS }, () => generateSealKeys());
    const s = sealInvoice({ invoice, issuerSigningKey: issuerSig.secretKey, recipients: ks.map((k) => ({ mlkemPublicKey: k.mlkemPublicKey })) });
    for (const k of ks) expect(openInvoice({ envelope: s.envelope, keys: k }).invoice).toEqual(invoice);
  });
});

describe("invoice validation", () => {
  const bad = (over: Record<string, unknown>) => code(() => validateInvoice({ ...makeInvoice(), ...over }));

  it("accepts the spec example shape", () => expect(code(() => validateInvoice(makeInvoice()))).toBeUndefined());
  it("accepts a memo-less invoice and qor1 addresses", () => {
    const { memo: _m, ...rest } = makeInvoice();
    void _m;
    expect(code(() => validateInvoice({ ...rest, issuer: "qor1" + "q".repeat(38) }))).toBeUndefined();
  });
  it("REJECTS any payout / bank-details field (the core anti-fraud rule)", () => {
    for (const k of ["payout", "payoutAddress", "bankDetails", "iban", "paymentAddress"]) {
      expect(bad({ [k]: "0x3333333333333333333333333333333333333333" }), k).toBe("INVALID_INVOICE");
    }
    expect(code(() => validateInvoice({ ...makeInvoice(), lines: [{ description: "x", qty: 1, unitPrice: "450.00", payout: "0x1" }] }))).toBe("INVALID_INVOICE");
  });
  it("rejects bad shape", () => {
    expect(bad({ version: "truebill/2" })).toBe("INVALID_INVOICE");
    expect(bad({ issuer: "acme" })).toBe("INVALID_INVOICE");
    expect(bad({ customer: "0x12" })).toBe("INVALID_INVOICE");
    expect(bad({ issuedAt: "yesterday" })).toBe("INVALID_INVOICE");
    expect(bad({ issuedAt: "2026-02-31T00:00:00Z" })).toBe("INVALID_INVOICE");
    expect(bad({ issuedAt: "2026-13-01T00:00:00Z" })).toBe("INVALID_INVOICE");
    expect(bad({ issuedAt: "2026-11-28T24:00:00Z" })).toBe("INVALID_INVOICE");
    expect(bad({ issuedAt: "2026-11-28T10:00:00+01:00" })).toBe("INVALID_INVOICE");
    expect(bad({ dueAt: "2026-11-01T00:00:00Z" })).toBe("INVALID_INVOICE");
    expect(bad({ nonce: "xyz" })).toBe("INVALID_INVOICE");
    expect(bad({ nonce: "00112233445566778899AABBCCDDEEFF" })).toBe("INVALID_INVOICE");
    expect(bad({ currency: "f USD" })).toBe("INVALID_INVOICE");
    expect(bad({ lines: [] })).toBe("INVALID_INVOICE");
    expect(bad({ invoiceId: "" })).toBe("INVALID_INVOICE");
    expect(code(() => validateInvoice(null))).toBe("INVALID_INVOICE");
    expect(code(() => validateInvoice([]))).toBe("INVALID_INVOICE");
  });
  it("rejects bad lines and totals", () => {
    const line = (o: object) => ({ lines: [{ description: "d", qty: 1, unitPrice: "1.00", ...o }], total: "1.00" });
    expect(bad(line({ qty: 0 }))).toBe("INVALID_INVOICE");
    expect(bad(line({ qty: 1.5 }))).toBe("INVALID_INVOICE");
    expect(bad(line({ qty: -2 }))).toBe("INVALID_INVOICE");
    expect(bad(line({ unitPrice: "-1" }))).toBe("INVALID_INVOICE");
    expect(bad(line({ unitPrice: "1e3" }))).toBe("INVALID_INVOICE");
    expect(bad(line({ unitPrice: "1.0000001" }))).toBe("INVALID_INVOICE");
    expect(bad(line({ description: "" }))).toBe("INVALID_INVOICE");
    expect(bad({ total: "449.99" })).toBe("INVALID_INVOICE"); // does not match the lines
    expect(bad({ total: "450" })).toBeUndefined(); // 450 == 450.00, numerically equal
  });
  it("total must equal the sum of qty * unitPrice across lines", () => {
    const lines = [{ description: "a", qty: 3, unitPrice: "19.99" }, { description: "b", qty: 2, unitPrice: "0.005" }];
    // 3 * 19.99 + 2 * 0.005 = 59.97 + 0.01 = 59.98
    expect(bad({ lines, total: "59.98" })).toBeUndefined();
    expect(bad({ lines, total: "59.97" })).toBe("INVALID_INVOICE");
    expect(bad({ lines, total: "59.977" })).toBe("INVALID_INVOICE");
    expect(bad({ lines, total: "60.00" })).toBe("INVALID_INVOICE");
  });
  it("amount helpers", () => {
    expect(parseAmount("450.00")).toBe(450_000_000n);
    expect(parseAmount("0.000001")).toBe(1n);
    expect(formatAmount(450_500_000n)).toBe("450.5");
    expect(formatAmount(0n)).toBe("0");
  });
  it("sealInvoice refuses an invalid invoice", () => {
    const { issuerSig, customer } = world();
    expect(code(() => sealInvoice({
      invoice: { ...makeInvoice(), payout: "0xabc" } as unknown as Invoice,
      issuerSigningKey: issuerSig.secretKey, recipients: [{ mlkemPublicKey: customer.mlkemPublicKey }],
    }))).toBe("INVALID_INVOICE");
  });
});

describe("canonical form and hash", () => {
  it("is independent of key order, at every depth", () => {
    const a = makeInvoice();
    const reverse = (v: unknown): unknown =>
      Array.isArray(v) ? v.map(reverse)
      : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reverse(x)]))
      : v;
    const b = reverse(a) as Invoice;
    expect(Object.keys(b)).not.toEqual(Object.keys(a)); // really reordered
    expect(toHex(canonicalize(a))).toBe(toHex(canonicalize(b)));
    expect(toHex(invoiceHash(a))).toBe(toHex(invoiceHash(b)));
  });
  it("omitted and undefined optional fields hash the same", () => {
    const { memo: _m, ...without } = makeInvoice();
    void _m;
    expect(toHex(invoiceHash(without))).toBe(toHex(invoiceHash({ ...without, memo: undefined })));
  });
  it("any field change changes the hash", () => {
    const base = toHex(invoiceHash(makeInvoice()));
    for (const over of [{ total: "451.00", lines: [{ description: "Logo design", qty: 1, unitPrice: "451.00" }] }, { memo: "x" }, { customer: ISSUER_ADDR }, { nonce: "ff".repeat(16) }, { invoiceId: "INV-2026-0043" }]) {
      expect(toHex(invoiceHash(makeInvoice(over as Partial<Invoice>)))).not.toBe(base);
    }
  });
  it("rejects floats (money must be strings)", () => {
    expect(code(() => canonicalize({ a: 1.5 }))).toBe("INVALID_INVOICE");
    expect(code(() => canonicalize({ a: NaN }))).toBe("INVALID_INVOICE");
  });
  it("golden vector: hash of the spec example is stable across versions and platforms", () => {
    expect(new TextDecoder().decode(canonicalize(makeInvoice()))).toBe(
      '{"currency":"fUSD","customer":"0x2222222222222222222222222222222222222222","dueAt":"2026-12-12T00:00:00Z","invoiceId":"INV-2026-0042","issuedAt":"2026-11-28T10:00:00Z","issuer":"0x1111111111111111111111111111111111111111","lines":[{"description":"Logo design","qty":1,"unitPrice":"450.00"}],"memo":"Milestone 1","nonce":"00112233445566778899aabbccddeeff","total":"450.00","version":"truebill/1"}',
    );
    expect(toHex(invoiceHash(makeInvoice()))).toBe("a54d55d0de1704191ca4c04741be27ce9a2e8f386db62552fd8ca9f6db9ba65b");
  });
  it("nonce helper", () => {
    expect(newNonce()).toMatch(/^[0-9a-f]{32}$/);
    expect(newNonce()).not.toBe(newNonce());
    expect(fromHex("0x00ff")).toEqual(new Uint8Array([0, 255]));
  });
});
