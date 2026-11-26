import { formatAmount, newNonce, parseAmount, validateInvoice, type Invoice, type InvoiceLine } from "truebill-envelope";
import { keccak256, stringToBytes, type Hex } from "viem";
import { CURRENCY } from "./config";

export interface DraftLine {
  description: string;
  qty: string;
  unitPrice: string;
}

export interface DraftInvoice {
  invoiceId: string;
  customer: string;
  /** YYYY-MM-DD, interpreted as the end of that day UTC. */
  dueDate: string;
  memo: string;
  lines: DraftLine[];
}

/** UTC timestamp without milliseconds, as the invoice schema requires. */
export const utcNow = (d = new Date()): string => d.toISOString().replace(/\.\d{3}Z$/, "Z");

export function suggestInvoiceId(d = new Date(), seq = Math.floor(Math.random() * 9000) + 1000): string {
  return `INV-${d.getUTCFullYear()}-${seq}`;
}

/** The on-chain id is the keccak256 of the human invoice id (scoped to the issuer by the contract). */
export const invoiceIdBytes32 = (invoiceId: string): Hex => keccak256(stringToBytes(invoiceId));

/** Total in micro-units (6 dp) from draft lines, or null while any line is incomplete/invalid. */
export function draftTotal(lines: DraftLine[]): bigint | null {
  try {
    let sum = 0n;
    for (const l of lines) {
      if (!/^[1-9]\d{0,8}$/.test(l.qty)) return null;
      sum += BigInt(l.qty) * parseAmount(l.unitPrice);
    }
    return sum;
  } catch {
    return null;
  }
}

/**
 * Turns the form into a strictly-valid Invoice v1. Throws EnvelopeError with a readable
 * message on anything the schema rejects. There is no payout field, by design.
 */
export function buildInvoice(d: DraftInvoice, issuer: string, now = new Date()): Invoice {
  const lines: InvoiceLine[] = d.lines.map((l) => ({ description: l.description.trim(), qty: Number(l.qty), unitPrice: l.unitPrice }));
  const total = draftTotal(d.lines);
  if (total === null) throw new Error("Check the quantities and unit prices on each line.");
  const invoice: Invoice = {
    version: "truebill/1",
    invoiceId: d.invoiceId.trim(),
    issuer,
    customer: d.customer.trim(),
    issuedAt: utcNow(now),
    dueAt: `${d.dueDate}T23:59:59Z`,
    currency: CURRENCY,
    lines,
    total: formatAmount(total),
    nonce: newNonce(),
  };
  if (d.memo.trim()) invoice.memo = d.memo.trim();
  validateInvoice(invoice);
  return invoice;
}

export const totalToUnits = (invoice: Invoice): bigint => parseAmount(invoice.total, "total");
