/**
 * Shared fixtures so the web app, the agent and this package run THE SAME scenarios.
 * Test-only: import from "truebill-verify/testing". Not used by production code.
 */
import { bytesToHex, encodeAbiParameters, keccak256, stringToBytes, type Hex, type PublicClient } from "viem";
import { deriveBusinessKeys, generateBusinessMnemonic, invoiceHash, newNonce, sealInvoice, type Invoice } from "truebill-envelope";
import type { AnchorRecord, BusinessRecord, CheckId, ChainReader } from "./index.js";

export const ISSUER = "0x1111111111111111111111111111111111111111";
export const CUSTOMER = "0x2222222222222222222222222222222222222222";
export const PAYOUT = "0x3333333333333333333333333333333333333333";
const ZERO = "0x0000000000000000000000000000000000000000";

export const acme = deriveBusinessKeys(generateBusinessMnemonic());
export const scammer = deriveBusinessKeys(generateBusinessMnemonic());
export const customerKeys = deriveBusinessKeys(generateBusinessMnemonic());
export const stranger = deriveBusinessKeys(generateBusinessMnemonic());

export interface World {
  business: BusinessRecord | Error;
  anchor: AnchorRecord | null | Error;
}

export function makeInvoice(over: Partial<Invoice> = {}): Invoice {
  return {
    version: "truebill/1", invoiceId: "INV-1", issuer: ISSUER, customer: CUSTOMER,
    issuedAt: "2026-11-26T10:00:00Z", dueAt: "2026-12-20T23:59:59Z", currency: "fUSD",
    lines: [{ description: "Logo", qty: 2, unitPrice: "225.50" }], total: "451", nonce: newNonce(), ...over,
  };
}

export const goodBusiness = (): BusinessRecord => ({ registered: true, name: "Acme Supplies", mldsaPublicKey: acme.signing.publicKey, payout: PAYOUT, hasPendingPayoutChange: false });
export const goodAnchor = (inv: Invoice): AnchorRecord => ({ issuer: ISSUER, customer: CUSTOMER, invoiceHash: invoiceHash(inv), amount: 451_000_000n, paid: false, disputed: false });

export const worldReader = (w: World): ChainReader => ({
  getBusiness: async () => { if (w.business instanceof Error) throw w.business; return w.business; },
  getAnchor: async () => { if (w.anchor instanceof Error) throw w.anchor; return w.anchor; },
});

/** A viem-shaped client answering the same World, so the real viem adapter is exercised too. */
export function fakeViemClient(w: World): Pick<PublicClient, "readContract"> {
  const readContract = (async ({ functionName, args }: { functionName: string; args: readonly unknown[] }) => {
    if (functionName === "getBusiness") {
      if (w.business instanceof Error) throw w.business;
      const b = w.business;
      return [{ name: b.name, mldsaPubKey: bytesToHex(b.mldsaPublicKey), mlkemPubKey: "0x", payout: b.payout, pendingPayout: ZERO, effectiveAt: b.hasPendingPayoutChange ? 1n : 0n, registeredAt: b.registered ? 1n : 0n, verifiedLevel: 0 }, b.registered, false, b.hasPendingPayoutChange];
    }
    if (functionName === "invoiceKey") return keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [args[0] as Hex, args[1] as Hex]));
    if (functionName === "getInvoice") {
      if (w.anchor instanceof Error) throw w.anchor;
      const a = w.anchor;
      const zero32 = ("0x" + "00".repeat(32)) as Hex;
      return a
        ? { issuer: a.issuer, customer: a.customer, invoiceHash: bytesToHex(a.invoiceHash), amount: a.amount, anchoredAt: 1n, paidAt: a.paid ? 2n : 0n, disputed: a.disputed, paidVia: a.paid ? 1 : 0, paymentRef: zero32, disputeReason: zero32, ciphertextURI: "x" }
        : { issuer: ZERO, customer: ZERO, invoiceHash: zero32, amount: 0n, anchoredAt: 0n, paidAt: 0n, disputed: false, paidVia: 0, paymentRef: zero32, disputeReason: zero32, ciphertextURI: "" };
    }
    throw new Error(`unexpected read ${functionName}`);
  }) as unknown as Pick<PublicClient, "readContract">["readContract"];
  return { readContract };
}

export interface Scenario {
  name: string;
  invoice: Invoice;
  /** Envelope sealed to `customerKeys` (what a customer or agent would download). */
  envelope: Uint8Array;
  signature: Uint8Array;
  world: World;
  opener: string;
  maxTotal?: bigint;
  /** Exactly which checks must fail. */
  failed: CheckId[];
}

function sealed(invoice: Invoice, signer = acme) {
  return sealInvoice({ invoice, issuerSigningKey: signer.signing.secretKey, recipients: [{ mlkemPublicKey: customerKeys.seal.mlkemPublicKey }] });
}

/** Built fresh each call (new nonces / signatures). The single source of truth for both callers' suites. */
export function scenarios(): Scenario[] {
  const mk = (name: string, failed: CheckId[], o: { invoice?: Invoice; signedInvoice?: Invoice; signer?: typeof acme; world?: (inv: Invoice) => Partial<World>; opener?: string; maxTotal?: bigint } = {}): Scenario => {
    const invoice = o.invoice ?? makeInvoice();
    const s = sealed(o.signedInvoice ?? invoice, o.signer);
    // The envelope carries the invoice that was SIGNED; `invoice` is what the verifier is shown (may differ = tampering).
    const envelopeInvoice = o.signedInvoice ?? invoice;
    return {
      name, failed, invoice: envelopeInvoice, envelope: s.envelope, signature: s.signature,
      world: { business: goodBusiness(), anchor: goodAnchor(o.invoice ?? invoice), ...o.world?.(invoice) },
      opener: o.opener ?? CUSTOMER, maxTotal: o.maxTotal,
    };
  };
  const inv = makeInvoice();
  const tampered = makeInvoice({ lines: [{ description: "Logo", qty: 20, unitPrice: "225.50" }], total: "4510" });
  return [
    mk("genuine invoice passes all six", []),
    mk("issuer not registered", [1, 2, 4], { world: () => ({ business: { ...goodBusiness(), registered: false } }) }),
    mk("signed by a different key (impersonation)", [2], { signer: scammer }),
    mk("record differs from the invoice (tampered after anchoring)", [3], { invoice: tampered, world: () => ({ anchor: goodAnchor(inv) }) }),
    mk("never anchored", [3, 6], { world: () => ({ anchor: null }) }),
    mk("anchor unreadable", [3, 6], { world: () => ({ anchor: new Error("rpc down") }) }),
    mk("anchored amount differs", [3], { world: (i) => ({ anchor: { ...goodAnchor(i), amount: 1n } }) }),
    mk("anchored customer differs", [3], { world: (i) => ({ anchor: { ...goodAnchor(i), customer: PAYOUT } }) }),
    mk("pending payout change", [4], { world: () => ({ business: { ...goodBusiness(), hasPendingPayoutChange: true } }) }),
    mk("addressed to someone else", [5], { opener: "0x4444444444444444444444444444444444444444" }),
    mk("already paid", [6], { world: (i) => ({ anchor: { ...goodAnchor(i), paid: true } }) }),
    mk("disputed", [6], { world: (i) => ({ anchor: { ...goodAnchor(i), disputed: true } }) }),
    mk("over the customer's limit", [6], { maxTotal: 450_999_999n }),
    mk("exactly at the limit passes", [], { maxTotal: 451_000_000n }),
    mk("registry unreadable (fails closed)", [1, 2, 4], { world: () => ({ business: new Error("boom") }) }),
  ];
}
