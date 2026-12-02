import type { Address, Hex } from "viem";
import { invoiceAnchorAbi } from "../abi/invoiceAnchor";
import { scanLogs } from "./logScan";
import { anchorsFromCalls, type CrossVmSource } from "truebill-verify";

/** The part of an anchored invoice that says how it ended. Read from chain; never touches invoice contents. */
export interface Outcome {
  customer: string;
  /** Token base units (6 dp), as declared by the sender. */
  amount: bigint;
  anchoredAt: number;
  paidAt: number;
  paidVia: "none" | "contract" | "declared";
  disputed: boolean;
}

export interface SupplierRecord {
  issued: number;
  /** Settled by the contract: funds really moved to the registered payout. */
  paid: number;
  /** The customer says it paid elsewhere. A claim, not proof. */
  declared: number;
  disputed: number;
  open: number;
  customers: number;
  /** Distinct customers who paid through the contract. */
  payingCustomers: number;
  /** Declared volume of contract-paid invoices, token base units. */
  paidVolume: bigint;
  avgDaysToPay: number | null;
  firstAt: number | null;
  /** Only the newest invoices were read; the numbers describe those. */
  partial: boolean;
}

export function summarize(list: readonly Outcome[], partial = false): SupplierRecord {
  const paidList = list.filter((o) => o.paidVia === "contract");
  const waits = paidList.filter((o) => o.paidAt >= o.anchoredAt && o.paidAt > 0).map((o) => (o.paidAt - o.anchoredAt) / 86_400);
  return {
    issued: list.length,
    paid: paidList.length,
    declared: list.filter((o) => o.paidVia === "declared").length,
    disputed: list.filter((o) => o.disputed).length,
    open: list.filter((o) => o.paidVia === "none" && !o.disputed).length,
    customers: new Set(list.map((o) => o.customer.toLowerCase())).size,
    payingCustomers: new Set(paidList.map((o) => o.customer.toLowerCase())).size,
    paidVolume: paidList.reduce((s, o) => s + o.amount, 0n),
    avgDaysToPay: waits.length ? waits.reduce((a, b) => a + b, 0) / waits.length : null,
    firstAt: list.length ? Math.min(...list.map((o) => o.anchoredAt)) : null,
    partial,
  };
}

export type Standing = "none" | "new" | "caution" | "established";

export interface RecordSummary {
  standing: Standing;
  headline: string;
  /** Short plain-English lines, most important first. */
  lines: string[];
  /** Always shown: what this record cannot tell you. */
  caveat: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Duration like "under a day", "3 days" or "2.5 days". */
export function formatDays(d: number): string {
  if (d < 1) return "under a day";
  const r = Math.round(d * 10) / 10;
  return `${Number.isInteger(r) ? r : r.toFixed(1)} ${r === 1 ? "day" : "days"}`;
}

export function describeRecord(r: SupplierRecord): RecordSummary {
  const caveat = "This is public chain history. A business can pay its own invoices to build a record, so look at how many different customers have paid it, and still confirm a new sender by a channel you trust.";
  if (r.issued === 0) return { standing: "none", headline: "No invoices recorded yet", lines: ["This business has never recorded an invoice."], caveat };
  const lines = [`${plural(r.issued, "invoice")} issued to ${plural(r.customers, "customer")}${r.partial ? " (newest invoices only)" : ""}.`];
  if (r.paid) lines.push(`${r.paid} paid through the contract by ${plural(r.payingCustomers, "customer")}${r.avgDaysToPay !== null ? `, on average after ${formatDays(r.avgDaysToPay)}` : ""}.`);
  if (r.declared) lines.push(`${plural(r.declared, "invoice")} marked paid by the customer outside TrueBill (a claim, not proof).`);
  if (r.disputed) lines.push(`${r.disputed} of ${r.issued} ${r.disputed === 1 ? "was" : "were"} disputed by the customer.`);
  if (r.open) lines.push(`${r.open} still open.`);
  // A dispute outweighs any amount of good history: say so first.
  if (r.disputed) return { standing: "caution", headline: `${plural(r.disputed, "dispute")} on record`, lines: [lines[0]!, ...lines.slice(1).sort((a, b) => Number(/disputed/.test(b)) - Number(/disputed/.test(a)))], caveat };
  if (r.paid === 0) return { standing: "new", headline: "New sender: nobody has paid it through TrueBill yet", lines, caveat };
  if (r.payingCustomers < 2) return { standing: "new", headline: "Limited history: one paying customer so far", lines, caveat };
  return { standing: "established", headline: `Paid by ${plural(r.payingCustomers, "customer")}, no disputes`, lines, caveat };
}

const MAX_INVOICES = 200;
const BATCH = 20;

type Reader = {
  getBlockNumber: (a?: { cacheTime?: number }) => Promise<bigint>;
  getContractEvents: (a: never) => Promise<readonly { args: { key?: Hex } }[]>;
  readContract: (a: never) => Promise<unknown>;
};

/** Reads an issuer's anchored invoices (newest {@link MAX_INVOICES}) and how each ended. */
export async function loadSupplierRecord(client: Reader, anchor: Address, issuer: Address, fromBlock: bigint, crossVm?: CrossVmSource): Promise<SupplierRecord> {
  const logs = await scanLogs(
    () => client.getBlockNumber({ cacheTime: 0 }),
    fromBlock,
    (r) => client.getContractEvents({ address: anchor, abi: invoiceAnchorAbi, eventName: "InvoiceAnchored", args: { issuer }, fromBlock: r.from, toBlock: r.to } as never) as Promise<{ args: { key?: Hex } }[]>,
  );
  const found = logs.map((l) => l.args.key).filter((k): k is Hex => !!k);
  // Invoices sent with a post-quantum-signed transaction emit no EVM logs; they are found by their calls.
  if (crossVm) {
    const { calls } = await crossVm(anchor, Number(fromBlock));
    for (const a of anchorsFromCalls(calls)) if (a.issuer === issuer.toLowerCase()) found.push(a.key);
  }
  const keys = [...new Set(found)];
  const partial = keys.length > MAX_INVOICES;
  const recent = keys.slice(-MAX_INVOICES);
  const outcomes: Outcome[] = [];
  for (let i = 0; i < recent.length; i += BATCH) {
    const got = await Promise.all(recent.slice(i, i + BATCH).map(async (key) => {
      const inv = (await client.readContract({ address: anchor, abi: invoiceAnchorAbi, functionName: "getInvoice", args: [key] } as never)) as {
        customer: string; amount: bigint; anchoredAt: bigint; paidAt: bigint; paidVia: number; disputed: boolean;
      };
      return { customer: inv.customer, amount: BigInt(inv.amount), anchoredAt: Number(inv.anchoredAt), paidAt: Number(inv.paidAt), paidVia: inv.paidVia === 1 ? "contract" : inv.paidVia === 2 ? "declared" : "none", disputed: inv.disputed } as Outcome;
    }));
    outcomes.push(...got.filter((o) => o.anchoredAt > 0));
  }
  return summarize(outcomes, partial);
}
