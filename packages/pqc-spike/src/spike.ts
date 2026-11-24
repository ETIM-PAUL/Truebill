/**
 * Phase 3 PQC spike. Environment-neutral: the same code runs in Node (vitest)
 * and in a real browser (see browser/). Uses only the official QoreChain
 * libraries; no primitive is hand-rolled.
 */
import { mldsa87, mlkem1024, shake256 } from "@qorechain/pqc";
import { generateSealKeys, open, recipientOf, seal } from "@qorechain/qoreseal";

export const CHAIN_ID = "qorechain-diana";
export const PURPOSE = "truebill-invoice-v1";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Canonical JSON: keys sorted recursively, compact, UTF-8. */
export function canonicalize(value: unknown): Uint8Array {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => [k, sort(x)]),
      );
    }
    return v;
  };
  return enc.encode(JSON.stringify(sort(value)));
}

/** invoiceHash = SHAKE-256(canonical JSON), 32 bytes. */
export const invoiceHash = (invoice: unknown) => shake256(canonicalize(invoice), 32);

export interface SpikeReport {
  signatureOk: boolean;
  tamperedSignatureRejected: boolean;
  wrongKeyRejected: boolean;
  pubKeyBytes: number;
  sigBytes: number;
  kemPubKeyBytes: number;
  kemCtBytes: number;
  kemRawRoundTrip: boolean;
  customerOpened: boolean;
  issuerOpened: boolean;
  thirdPartyRejected: boolean;
  tamperedEnvelopeRejected: boolean;
  envelopeBytes: number;
}

export function runSpike(): SpikeReport {
  const invoice = {
    version: "truebill/1",
    invoiceId: "INV-2026-0042",
    currency: "fUSD",
    lines: [{ description: "Logo design", qty: 1, unitPrice: "450.00" }],
    total: "450.00",
  };

  // --- ML-DSA-87 sign / verify over the invoice hash ---
  const issuerSig = mldsa87.keygen();
  const otherSig = mldsa87.keygen();
  const hash = invoiceHash(invoice);
  const signature = mldsa87.sign(issuerSig.secretKey, hash);
  const signatureOk = mldsa87.verify(issuerSig.publicKey, hash, signature);
  const bad = signature.slice();
  bad[10] = (bad[10] ?? 0) ^ 1;
  const tamperedSignatureRejected = !mldsa87.verify(issuerSig.publicKey, hash, bad);
  const wrongKeyRejected = !mldsa87.verify(otherSig.publicKey, hash, signature);

  // --- Raw ML-KEM-1024 sanity check ---
  const kem = mlkem1024.keygen();
  const { cipherText, sharedSecret } = mlkem1024.encapsulate(kem.publicKey);
  const kemRawRoundTrip = equal(sharedSecret, mlkem1024.decapsulate(kem.secretKey, cipherText));

  // --- Multi-recipient seal / open (QoreSeal: ML-KEM-1024 + X25519 hybrid) ---
  const customer = generateSealKeys();
  const issuer = generateSealKeys();
  const stranger = generateSealKeys();
  const payload = enc.encode(
    JSON.stringify({
      invoice,
      signature: Array.from(signature.slice(0, 8)), // shape only; real format is Phase 6
    }),
  );
  const envelope = seal({
    chainId: CHAIN_ID,
    purpose: PURPOSE,
    recipients: [recipientOf(customer), recipientOf(issuer)],
    plaintext: payload,
  });

  const customerOpened = equal(open({ chainId: CHAIN_ID, purpose: PURPOSE, envelope, keys: customer }), payload);
  const issuerOpened = equal(open({ chainId: CHAIN_ID, purpose: PURPOSE, envelope, keys: issuer }), payload);
  const thirdPartyRejected = throws(() => open({ chainId: CHAIN_ID, purpose: PURPOSE, envelope, keys: stranger }));
  const tampered = envelope.slice();
  tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
  const tamperedEnvelopeRejected = throws(() => open({ chainId: CHAIN_ID, purpose: PURPOSE, envelope: tampered, keys: customer }));

  void dec;
  return {
    signatureOk,
    tamperedSignatureRejected,
    wrongKeyRejected,
    pubKeyBytes: issuerSig.publicKey.length,
    sigBytes: signature.length,
    kemPubKeyBytes: kem.publicKey.length,
    kemCtBytes: cipherText.length,
    kemRawRoundTrip,
    customerOpened,
    issuerOpened,
    thirdPartyRejected,
    tamperedEnvelopeRejected,
    envelopeBytes: envelope.length,
  };
}

function equal(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
function throws(fn: () => unknown) {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}
