/**
 * truebill-verify: the six invoice checks, shared by the web app and the agent.
 *
 * Pure logic over an injected `ChainReader`, so the same code and the same tests serve the
 * browser (viem) and the Node agent. The LLM never decides authenticity: these checks do.
 *
 * Fail closed: any read error or missing data fails the checks that depend on it. Never throws.
 */
import { formatAmount, invoiceHash, parseAmount, verifyInvoiceSignature, bytesEqual, type Invoice } from "truebill-envelope";
import type { Lookalike } from "./lookalike.js";

export { anchorsFromCalls, invoiceKeyOf, registrationsFromCalls, type AnchoredFromCall, type CrossVmCall, type CrossVmSource, type RegisteredFromCall } from "./crossvm.js";
export { assessName, findLookalikes, nameSkeleton, needsAttention, type DirectoryEntry, type Lookalike, type NameAssessment, type NameStatus } from "./lookalike.js";

export type CheckId = 1 | 2 | 3 | 4 | 5 | 6;

export interface CheckResult {
  id: CheckId;
  /** Short name, e.g. "Issuer is registered". */
  title: string;
  passed: boolean;
  /** Plain-English explanation, shown to humans and logged by the agent. */
  message: string;
  /** True when the check failed only because chain data could not be read: retry later, do not treat as a verdict. */
  inconclusive?: boolean;
  /** True when the check does not apply (public verification has no recipient). Skipped checks do not count against `verified`. */
  skipped?: boolean;
}

export interface VerifyResult {
  verified: boolean;
  checks: CheckResult[];
  /** What was read from chain, for display (issuer name, payout, paid/disputed). Undefined if unreadable. */
  context: {
    issuerName?: string;
    payout?: string;
    paid?: boolean;
    disputed?: boolean;
    /** The sender carries an attester's verified badge. */
    issuerVerified?: boolean;
    /** Other registered businesses with a name that could be mistaken for the sender's. Not one of the six checks. */
    lookalikes?: Lookalike[];
    /** The look-alike search was configured but could not be completed (RPC trouble); treat the name as unconfirmed. */
    lookalikesUnknown?: boolean;
  };
}

export interface BusinessRecord {
  registered: boolean;
  name: string;
  mldsaPublicKey: Uint8Array;
  payout: string;
  hasPendingPayoutChange: boolean;
  /** Attester-set badge (BusinessRegistry.verifiedLevel != 0). Absent in readers that do not know. */
  verified?: boolean;
}

export interface AnchorRecord {
  issuer: string;
  customer: string;
  invoiceHash: Uint8Array;
  /** Token base units (6 dp). */
  amount: bigint;
  paid: boolean;
  disputed: boolean;
}

/** The only chain access the checks need. Implementations may throw; the checks treat that as "unreadable". */
export interface ChainReader {
  getBusiness(address: string): Promise<BusinessRecord>;
  /** The anchor for (issuer, invoiceId), or null if none was anchored. */
  getAnchor(issuer: string, invoiceId: string): Promise<AnchorRecord | null>;
  /**
   * Optional. Other registered businesses whose name could be mistaken for `name`. May throw; the result is then
   * reported as unknown, never as "none found".
   */
  findLookalikes?(account: string, name: string): Promise<Lookalike[]>;
}

export interface VerifyArgs {
  invoice: Invoice;
  /** ML-DSA-87 signature from the envelope. */
  signature: Uint8Array;
  /**
   * The address of the person or agent opening the invoice (check 5). Omit for PUBLIC verification (someone who is
   * not the recipient checking an invoice file): check 5 is then skipped and the other five decide the verdict.
   */
  openerAddress?: string;
  chain: ChainReader;
  /** Customer-set sanity limit in micro-units; invoices above it fail check 6. */
  maxTotal?: bigint;
}

const ZERO = "0x0000000000000000000000000000000000000000";
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isEvm = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);

const TITLES: Record<CheckId, string> = {
  1: "Issuer is registered",
  2: "Signature is genuine",
  3: "Matches the on-chain record",
  4: "Payout details are final",
  5: "Addressed to you",
  6: "Not paid, disputed or unusual",
};

export async function verifyInvoice(args: VerifyArgs): Promise<VerifyResult> {
  const { invoice } = args;
  const out = new Map<CheckId, CheckResult>();
  const set = (id: CheckId, passed: boolean, message: string, inconclusive = false) =>
    out.set(id, { id, title: TITLES[id], passed, message, ...(inconclusive ? { inconclusive: true } : {}) });
  const context: VerifyResult["context"] = {};

  let hash: Uint8Array | null = null;
  let total: bigint | null = null;
  try {
    hash = invoiceHash(invoice);
    total = parseAmount(invoice.total, "total");
  } catch {
    /* malformed invoice: checks below fail */
  }

  // ---- chain reads (each can fail independently) ----
  let business: BusinessRecord | null = null;
  let businessErr = false;
  if (isEvm(invoice.issuer)) {
    try {
      business = await args.chain.getBusiness(invoice.issuer);
    } catch {
      businessErr = true;
    }
  }
  let anchor: AnchorRecord | null = null;
  let anchorErr = false;
  try {
    anchor = await args.chain.getAnchor(invoice.issuer, invoice.invoiceId);
  } catch {
    anchorErr = true;
  }
  const registered = !!business && business.registered;
  if (registered) {
    context.issuerName = business!.name;
    context.payout = business!.payout;
  }
  if (registered) {
    context.issuerVerified = !!business!.verified;
    if (args.chain.findLookalikes) {
      try {
        context.lookalikes = await args.chain.findLookalikes(invoice.issuer, business!.name);
      } catch {
        context.lookalikesUnknown = true;
      }
    }
  }
  if (anchor) {
    context.paid = anchor.paid;
    context.disputed = anchor.disputed;
  }

  // 1. Issuer registered
  if (!isEvm(invoice.issuer)) set(1, false, "The issuer's address is not one this app can look up, so the sender cannot be confirmed.");
  else if (businessErr) set(1, false, "Could not read the business registry, so the sender cannot be confirmed. Try again.", true);
  else if (!registered) set(1, false, "The sender is not a registered business. Anyone could have created this invoice.");
  else set(1, true, `The sender is the registered business "${business!.name}".`);

  // 2. Signature over the recomputed hash under the registered key
  if (businessErr) set(2, false, "The signature cannot be checked because the business registry could not be read. Try again.", true);
  else if (!registered || !hash) set(2, false, "The signature cannot be checked without a registered sender key.");
  else if (args.signature.length === 0 || !verifyInvoiceSignature({ invoiceHash: hash, signature: args.signature, issuerPublicKey: business!.mldsaPublicKey })) {
    set(2, false, "The signature does not match this invoice and the sender's registered key. It was not signed by this business, or it was altered.");
  } else set(2, true, "The invoice carries a valid quantum-safe signature from the sender's registered key.");

  // 3. Anchor record agrees with the invoice
  if (anchorErr) set(3, false, "Could not read the on-chain record, so the invoice cannot be matched to it. Try again.", true);
  else if (!anchor) set(3, false, "This invoice was never recorded on chain by its sender.");
  else if (!hash || total === null) set(3, false, "The invoice is malformed.");
  else if (!same(anchor.issuer, invoice.issuer)) set(3, false, "The on-chain record belongs to a different sender.");
  else if (!bytesEqual(anchor.invoiceHash, hash)) set(3, false, "The invoice does not match what the sender recorded on chain. It has been changed since.");
  else if (anchor.amount !== total) set(3, false, `The on-chain amount (${formatAmount(anchor.amount)}) differs from the invoice total (${invoice.total}).`);
  else if (!same(anchor.customer, invoice.customer)) set(3, false, "The on-chain record names a different customer than the invoice.");
  else set(3, true, "The invoice matches the sender's on-chain record exactly: hash, amount and customer.");

  // 4. Payout final
  if (businessErr) set(4, false, "Payout details cannot be confirmed because the business registry could not be read. Try again.", true);
  else if (!registered) set(4, false, "Payout details cannot be confirmed for an unregistered sender.");
  else if (business!.hasPendingPayoutChange) set(4, false, "The sender has a pending change to their payout address. Do not pay until it is final.");
  else if (business!.payout === ZERO) set(4, false, "The sender has no payout address on record.");
  else set(4, true, "The sender's payout address is registered and has no pending change.");

  // 5. Addressed to the opener
  if (args.openerAddress === undefined) out.set(5, { id: 5, title: TITLES[5], passed: true, skipped: true, message: "Not checked: public verification has no particular recipient." });
  else if (!isEvm(invoice.customer) || !isEvm(args.openerAddress)) set(5, false, "Cannot compare addresses.");
  else if (!same(invoice.customer, args.openerAddress)) set(5, false, "This invoice is addressed to a different account than yours.");
  else set(5, true, "The invoice is addressed to you.");

  // 6. Not paid / disputed / over limit / zero
  if (anchorErr) set(6, false, "Payment status is unknown because the on-chain record could not be read.", true);
  else if (!anchor) set(6, false, "Payment status is unknown because the on-chain record could not be read.");
  else if (anchor.paid) set(6, false, "This invoice is already marked as paid.");
  else if (anchor.disputed) set(6, false, "This invoice has been disputed.");
  else if (total === null || total <= 0n) set(6, false, "The invoice total is not a positive amount.");
  else if (args.maxTotal !== undefined && total > args.maxTotal) set(6, false, `The total (${invoice.total}) is above your limit of ${formatAmount(args.maxTotal)}.`);
  else set(6, true, "Not paid, not disputed, and within your limit.");

  const checks = ([1, 2, 3, 4, 5, 6] as CheckId[]).map((id) => out.get(id)!);
  return { verified: checks.every((c) => c.passed), checks, context };
}
