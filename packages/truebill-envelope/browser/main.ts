import { mldsa87 } from "@qorechain/pqc";
import { bytesEqual, canonicalize, generateSealKeys, newNonce, openInvoice, sealInvoice, verifyInvoiceSignature, type Invoice } from "../src/index";

const out = document.getElementById("out")!;
const w = window as unknown as { __SPIKE__: unknown };
try {
  const t0 = performance.now();
  const issuerSig = mldsa87.keygen();
  const customer = generateSealKeys();
  const issuerKem = generateSealKeys();
  const stranger = generateSealKeys();
  const invoice: Invoice = {
    version: "truebill/1", invoiceId: "INV-2026-0042",
    issuer: "0x1111111111111111111111111111111111111111", customer: "0x2222222222222222222222222222222222222222",
    issuedAt: "2026-11-28T10:00:00Z", dueAt: "2026-12-12T00:00:00Z", currency: "fUSD",
    lines: [{ description: "Logo design — ünïcode ✓", qty: 1, unitPrice: "450.00" }], total: "450.00", nonce: newNonce(),
  };
  const sealed = sealInvoice({ invoice, issuerSigningKey: issuerSig.secretKey, recipients: [customer, issuerKem].map((k) => ({ mlkemPublicKey: k.mlkemPublicKey })) });
  const c = openInvoice({ envelope: sealed.envelope, keys: customer });
  const i = openInvoice({ envelope: sealed.envelope, keys: issuerKem });
  let thirdPartyRejected = false;
  try { openInvoice({ envelope: sealed.envelope, keys: stranger }); } catch { thirdPartyRejected = true; }
  const report = {
    customerOpened: bytesEqual(canonicalize(c.invoice), canonicalize(invoice)),
    issuerOpened: bytesEqual(canonicalize(i.invoice), canonicalize(invoice)),
    thirdPartyRejected,
    hashMatches: bytesEqual(c.invoiceHash, sealed.invoiceHash),
    signatureValid: verifyInvoiceSignature({ invoiceHash: c.invoiceHash, signature: c.signature, issuerPublicKey: issuerSig.publicKey }),
    envelopeBytes: sealed.envelope.length,
  };
  w.__SPIKE__ = { ok: true, report, ms: performance.now() - t0 };
  out.textContent = JSON.stringify(report, null, 2);
} catch (e) {
  w.__SPIKE__ = { ok: false, error: String(e) };
  out.textContent = String(e);
}
