import { mldsa87 } from "@qorechain/pqc";
import {
  isQoreSealError,
  open as qsOpen,
  seal as qsSeal,
  validateMlkemPublicKey,
  type SealKeyPair,
  type SealRecipient,
} from "@qorechain/qoreseal";
import { canonicalize, invoiceHash } from "./canonical.js";
import { EnvelopeError } from "./errors.js";
import { fromHex, toHex, bytesEqual } from "./bytes.js";
import { validateInvoice, type Invoice } from "./invoice.js";

/** Domain-separation label passed to QoreSeal (feeds the key-wrapping KDF). */
export const PURPOSE = "truebill-invoice-v1";
export const PAYLOAD_FORMAT = "truebill-envelope/1";
export const MLDSA87_SIG_LENGTH = 4627;
export const MLDSA87_PUBKEY_LENGTH = 2592;
/** QoreChain testnet Cosmos chain id; bound into every wrapping key. Callers may override. */
export const DEFAULT_CHAIN_ID = "qorechain-diana";
/** More recipients than this is a misuse of an invoice envelope (customer + issuer is the norm). */
export const MAX_ENVELOPE_RECIPIENTS = 8;

const dec = new TextDecoder();

export interface SealInvoiceArgs {
  invoice: Invoice;
  /** Issuer's ML-DSA-87 secret key (4896 bytes). Never leaves the caller. */
  issuerSigningKey: Uint8Array;
  /**
   * Public ML-KEM-1024 keys to seal to. Include the customer AND the issuer's
   * own copy. Obtain the customer's from the chain's KEM registry or BusinessRegistry.
   */
  recipients: { mlkemPublicKey: Uint8Array }[];
  chainId?: string;
}

export interface SealedInvoice {
  /** Opaque bytes to upload to storage. Contains no plaintext. */
  envelope: Uint8Array;
  /** 32-byte hash to anchor on chain. */
  invoiceHash: Uint8Array;
  /** ML-DSA-87 signature over `invoiceHash` (also inside the envelope). */
  signature: Uint8Array;
}

/** Validate -> canonical hash -> ML-DSA-87 sign -> seal `{invoice, signature}` to every recipient. */
export function sealInvoice(args: SealInvoiceArgs): SealedInvoice {
  validateInvoice(args.invoice);
  if (args.recipients.length === 0) throw new EnvelopeError("NO_RECIPIENTS", "at least one recipient is required");
  if (args.recipients.length > MAX_ENVELOPE_RECIPIENTS) {
    throw new EnvelopeError("NO_RECIPIENTS", `at most ${MAX_ENVELOPE_RECIPIENTS} recipients`);
  }
  const recipients: SealRecipient[] = args.recipients.map((r, i) => {
    try {
      validateMlkemPublicKey(r.mlkemPublicKey);
    } catch (e) {
      throw new EnvelopeError("INVALID_KEY", `recipient ${i} has an invalid ML-KEM-1024 public key`, { cause: e });
    }
    return { mlkemPublicKey: r.mlkemPublicKey };
  });

  const hash = invoiceHash(args.invoice);
  let signature: Uint8Array;
  try {
    signature = mldsa87.sign(args.issuerSigningKey, hash);
  } catch (e) {
    throw new EnvelopeError("INVALID_KEY", "could not sign with the issuer's ML-DSA-87 key", { cause: e });
  }

  const plaintext = canonicalize({ format: PAYLOAD_FORMAT, invoice: args.invoice, signature: toHex(signature) });
  try {
    const envelope = qsSeal({
      chainId: args.chainId ?? DEFAULT_CHAIN_ID,
      purpose: PURPOSE,
      recipients,
      plaintext,
      mode: "mlkem", // pure post-quantum; recipients need only the registered ML-KEM key
    });
    return { envelope, invoiceHash: hash, signature };
  } catch (e) {
    throw new EnvelopeError("SEAL_FAILED", "sealing failed", { cause: e });
  }
}

export interface OpenedInvoice {
  invoice: Invoice;
  /** Recomputed from the decrypted invoice, never taken from the payload. */
  invoiceHash: Uint8Array;
  signature: Uint8Array;
}

/**
 * Decrypt with the recipient's own ML-KEM key. This proves only that the
 * envelope was addressed to you and is intact. It does NOT prove the issuer
 * signed it or that it matches the chain: run the six checks (truebill-verify).
 */
export function openInvoice(args: { envelope: Uint8Array; keys: SealKeyPair; chainId?: string }): OpenedInvoice {
  let plaintext: Uint8Array;
  try {
    plaintext = qsOpen({
      chainId: args.chainId ?? DEFAULT_CHAIN_ID,
      purpose: PURPOSE,
      envelope: args.envelope,
      keys: args.keys,
    });
  } catch (e) {
    if (isQoreSealError(e, "NOT_A_RECIPIENT")) {
      throw new EnvelopeError("NOT_A_RECIPIENT", "this envelope was not sealed to your key", { cause: e });
    }
    throw new EnvelopeError("DECRYPTION_FAILED", "could not decrypt the envelope (wrong key, wrong chain, or tampered)", { cause: e });
  }

  let payload: { format?: unknown; invoice?: unknown; signature?: unknown };
  try {
    payload = JSON.parse(dec.decode(plaintext));
  } catch (e) {
    throw new EnvelopeError("MALFORMED_PAYLOAD", "decrypted payload is not JSON", { cause: e });
  }
  if (payload.format !== PAYLOAD_FORMAT || typeof payload.signature !== "string") {
    throw new EnvelopeError("MALFORMED_PAYLOAD", "unrecognised payload format");
  }
  validateInvoice(payload.invoice);
  let signature: Uint8Array;
  try {
    signature = fromHex(payload.signature);
  } catch (e) {
    throw new EnvelopeError("MALFORMED_PAYLOAD", "signature is not valid hex", { cause: e });
  }
  if (signature.length !== MLDSA87_SIG_LENGTH) throw new EnvelopeError("MALFORMED_PAYLOAD", "signature has the wrong length");
  return { invoice: payload.invoice, invoiceHash: invoiceHash(payload.invoice), signature };
}

/** Check 2 primitive: ML-DSA-87 signature over `invoiceHash` under the issuer's registered key. Never throws. */
export function verifyInvoiceSignature(args: { invoiceHash: Uint8Array; signature: Uint8Array; issuerPublicKey: Uint8Array }): boolean {
  return mldsa87.verify(args.issuerPublicKey, args.invoiceHash, args.signature);
}

/** Check 3 primitive: does the recomputed hash equal the hash anchored on chain? */
export function matchesAnchor(computed: Uint8Array, anchored: Uint8Array): boolean {
  return bytesEqual(computed, anchored);
}
