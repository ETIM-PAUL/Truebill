import { PAYLOAD_FORMAT, fromHex, toHex, validateInvoice, type Invoice, MLDSA87_SIG_LENGTH } from "truebill-envelope";
import type { Address, Hex } from "viem";
import { businessRegistryAbi } from "../abi/businessRegistry";
import { invoiceAnchorAbi } from "../abi/invoiceAnchor";
import { invoiceIdBytes32, viemChainReader, type BusinessDirectory } from "truebill-verify/viem";
import { assessName, type Lookalike } from "truebill-verify";

/** The file a recipient can export from the Inbox and hand to anyone: the decrypted invoice plus the issuer's signature. */
export interface InvoiceFile {
  format: typeof PAYLOAD_FORMAT;
  invoice: Invoice;
  /** ML-DSA-87 signature, hex. */
  signature: string;
}

export const MAX_FILE_BYTES = 256 * 1024;

export function buildInvoiceFile(invoice: Invoice, signature: Uint8Array): InvoiceFile {
  return { format: PAYLOAD_FORMAT, invoice, signature: toHex(signature) };
}

/** Parses pasted/uploaded text strictly. Throws a plain-English Error; never returns partial data. */
export function parseInvoiceFile(text: string): { invoice: Invoice; signature: Uint8Array } {
  if (text.length > MAX_FILE_BYTES) throw new Error("That file is too large to be an invoice.");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("That is not a TrueBill invoice file (it is not valid JSON).");
  }
  const o = raw as { format?: unknown; invoice?: unknown; signature?: unknown } | null;
  if (!o || typeof o !== "object" || o.format !== PAYLOAD_FORMAT || typeof o.signature !== "string") {
    throw new Error("That is not a TrueBill invoice file. Use “Download verifiable copy” on an invoice in your inbox.");
  }
  try {
    validateInvoice(o.invoice);
  } catch (e) {
    throw new Error(`The invoice in this file is not valid: ${e instanceof Error ? e.message : "unknown problem"}`);
  }
  let signature: Uint8Array;
  try {
    signature = fromHex(o.signature);
  } catch {
    throw new Error("The signature in this file is not valid hex.");
  }
  if (signature.length !== MLDSA87_SIG_LENGTH) throw new Error("The signature in this file has the wrong length.");
  return { invoice: o.invoice as Invoice, signature };
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const ADDR = /^0x[0-9a-fA-F]{40}$/;

export type LookupInput = { kind: "key"; key: Hex } | { kind: "issuerAndId"; issuer: Address; invoiceId: string };

/** Accepts a pasted invoice key, or an issuer address plus invoice id. */
export function parseLookup(keyOrIssuer: string, invoiceId: string): LookupInput {
  const a = keyOrIssuer.trim();
  if (HEX32.test(a)) return { kind: "key", key: a.toLowerCase() as Hex };
  if (ADDR.test(a)) {
    if (!invoiceId.trim()) throw new Error("Enter the invoice ID that goes with that issuer address.");
    return { kind: "issuerAndId", issuer: a as Address, invoiceId: invoiceId.trim() };
  }
  throw new Error("Paste an invoice key (0x followed by 64 characters), or the issuer's address (0x + 40 characters) and the invoice ID.");
}

export interface PublicRecord {
  key: Hex;
  issuer: Address;
  issuerName: string;
  /** Attester-set KYB badge. */
  issuerVerified: boolean;
  pendingPayoutChange: boolean;
  customer: Address;
  /** Token base units (6 dp), as declared by the issuer. */
  amount: bigint;
  anchoredAt: number;
  paidVia: "none" | "contract" | "declared";
  disputed: boolean;
  /** Other registered businesses with a name that could be mistaken for the issuer's. */
  lookalikes?: Lookalike[];
  /** The look-alike search failed, so the name is unconfirmed. */
  lookalikesUnknown?: boolean;
}

type Reader = { readContract: (args: never) => Promise<unknown> };

/**
 * Reads only public chain data about an invoice, never its contents: who recorded it, for whom, how much they
 * declared, and its status. Returns null when no invoice was recorded under that key.
 */
export async function lookupPublic(client: Reader, registry: Address, anchor: Address, input: LookupInput, directory?: BusinessDirectory): Promise<PublicRecord | null> {
  const read = (args: unknown) => client.readContract(args as never);
  const key = input.kind === "key"
    ? input.key
    : ((await read({ address: anchor, abi: invoiceAnchorAbi, functionName: "invoiceKey", args: [input.issuer, invoiceIdBytes32(input.invoiceId)] })) as Hex);
  const inv = (await read({ address: anchor, abi: invoiceAnchorAbi, functionName: "getInvoice", args: [key] })) as {
    issuer: Address; customer: Address; amount: bigint; anchoredAt: bigint; paidVia: number; disputed: boolean;
  };
  if (inv.anchoredAt === 0n) return null;
  const [biz, registered, verified, pending] = (await read({ address: registry, abi: businessRegistryAbi, functionName: "getBusiness", args: [inv.issuer] })) as readonly [{ name: string }, boolean, boolean, boolean];
  let lookalikes: Lookalike[] | undefined;
  let lookalikesUnknown = false;
  if (registered && directory) {
    try {
      lookalikes = (await viemChainReader(client as never, registry, anchor, directory).findLookalikes!(inv.issuer, biz.name));
    } catch {
      lookalikesUnknown = true;
    }
  }
  return {
    key, issuer: inv.issuer, issuerName: registered ? biz.name : "", issuerVerified: verified, pendingPayoutChange: pending,
    customer: inv.customer, amount: inv.amount, anchoredAt: Number(inv.anchoredAt),
    paidVia: inv.paidVia === 1 ? "contract" : inv.paidVia === 2 ? "declared" : "none", disputed: inv.disputed,
    ...(lookalikes ? { lookalikes } : {}), ...(lookalikesUnknown ? { lookalikesUnknown } : {}),
  };
}

export type PublicVerdict = { tone: "green" | "amber" | "red" | "grey"; headline: string; detail: string };

/** One plain-English verdict for the public page. It never claims more than the chain shows. */
export function publicVerdict(r: PublicRecord | null): PublicVerdict {
  if (!r) return { tone: "red", headline: "No such invoice", detail: "No registered business has recorded an invoice under that key. If you were sent this invoice, do not pay it until the sender confirms it by a channel you already trust." };
  if (!r.issuerName) return { tone: "red", headline: "Unregistered sender", detail: "This invoice is recorded, but its sender is not in the business registry." };
  if (r.disputed) return { tone: "red", headline: "Disputed", detail: `The customer has disputed this invoice recorded by "${r.issuerName}".` };
  if (r.pendingPayoutChange) return { tone: "amber", headline: "Payout change pending", detail: `"${r.issuerName}" is changing where it gets paid. Nobody should pay its invoices until that change is final.` };
  if (r.paidVia === "contract") return { tone: "grey", headline: "Paid", detail: `This invoice recorded by "${r.issuerName}" was paid on chain to the sender's registered payout address.` };
  if (r.paidVia === "declared") return { tone: "grey", headline: "Marked paid by the customer", detail: "The customer says it was paid outside this system. That is a claim, not proof." };
  const name = assessName({ name: r.issuerName, verified: r.issuerVerified, lookalikes: r.lookalikes, unknown: r.lookalikesUnknown });
  if (name.status === "impersonation") return { tone: "red", headline: "Possible impersonation", detail: name.detail };
  if (name.status === "unknown") return { tone: "amber", headline: "Sender's name not confirmed", detail: name.detail };
  if (name.status === "shared-verified") return { tone: "amber", headline: "Name shared with another verified business", detail: name.detail };
  if (name.status === "shared") return { tone: "amber", headline: "Name shared, nobody verified", detail: name.detail };
  return { tone: "green", headline: `Recorded by ${r.issuerName}`, detail: `A registered business recorded this invoice on chain and it is unpaid with no pending payout change. This does not show what the invoice says: its contents are encrypted for the customer. ${name.detail}` };
}
