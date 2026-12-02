import { describe, expect, it } from "vitest";
import { describeRecord, formatDays, loadSupplierRecord, summarize, type Outcome } from "./reputation";

const DAY = 86_400;
const o = (over: Partial<Outcome> = {}): Outcome => ({ customer: "0x" + "1".repeat(40), amount: 10_000_000n, anchoredAt: 1_000_000, paidAt: 0, paidVia: "none", disputed: false, ...over });
const paid = (c: string, days: number, amount = 10_000_000n) => o({ customer: "0x" + c.repeat(40), paidVia: "contract", paidAt: 1_000_000 + days * DAY, amount });

describe("summarize", () => {
  it("counts outcomes, customers, volume and the average wait", () => {
    const r = summarize([paid("1", 2), paid("2", 4), o({ customer: "0x" + "3".repeat(40) }), o({ paidVia: "declared" }), o({ disputed: true })]);
    expect(r).toMatchObject({ issued: 5, paid: 2, declared: 1, disputed: 1, open: 1, customers: 3, payingCustomers: 2, paidVolume: 20_000_000n, avgDaysToPay: 3 });
  });
  it("is empty for no invoices", () => {
    expect(summarize([])).toMatchObject({ issued: 0, paid: 0, avgDaysToPay: null, firstAt: null });
  });
  it("treats customer addresses case-insensitively", () => {
    expect(summarize([paid("a", 1), { ...paid("a", 1), customer: "0x" + "A".repeat(40) }]).payingCustomers).toBe(1);
  });
  it("ignores impossible timestamps in the average", () => {
    expect(summarize([o({ paidVia: "contract", paidAt: 5 })]).avgDaysToPay).toBeNull();
  });
});

describe("describeRecord", () => {
  it("no history", () => expect(describeRecord(summarize([])).standing).toBe("none"));
  it("nobody has paid yet is a new sender", () => {
    const d = describeRecord(summarize([o(), o()]));
    expect(d.standing).toBe("new");
    expect(d.headline).toMatch(/nobody has paid/);
  });
  it("a single paying customer is limited history, not established", () => {
    expect(describeRecord(summarize([paid("1", 1), paid("1", 2), paid("1", 3)])).standing).toBe("new");
  });
  it("several paying customers and no disputes is established", () => {
    const d = describeRecord(summarize([paid("1", 1), paid("2", 3)]));
    expect(d).toMatchObject({ standing: "established", headline: "Paid by 2 customers, no disputes" });
    expect(d.lines.join(" ")).toMatch(/on average after 2 days/);
  });
  it("any dispute outweighs good history and is listed first", () => {
    const d = describeRecord(summarize([paid("1", 1), paid("2", 1), paid("3", 1), o({ disputed: true })]));
    expect(d.standing).toBe("caution");
    expect(d.headline).toBe("1 dispute on record");
    expect(d.lines[1]).toMatch(/disputed/);
  });
  it("customer-declared payments are labelled as claims and do not count as paid", () => {
    const d = describeRecord(summarize([o({ paidVia: "declared" }), o({ paidVia: "declared" })]));
    expect(d.standing).toBe("new");
    expect(d.lines.join(" ")).toMatch(/claim, not proof/);
  });
  it("always carries the self-payment caveat", () => {
    expect(describeRecord(summarize([paid("1", 1), paid("2", 1)])).caveat).toMatch(/pay its own invoices/);
  });
});

describe("formatDays", () => {
  it.each([[0.2, "under a day"], [1, "1 day"], [2, "2 days"], [2.46, "2.5 days"]])("%s", (d, t) => expect(formatDays(d)).toBe(t));
});

describe("loadSupplierRecord", () => {
  const ISSUER = ("0x" + "9".repeat(40)) as never;
  const key = (i: number) => `0x${i.toString(16).padStart(64, "0")}`;
  function fake(n: number, over: (i: number) => object = () => ({}), onRead?: () => void) {
    let reads = 0;
    return {
      reads: () => reads,
      getBlockNumber: async () => 20_000n,
      getContractEvents: async () => Array.from({ length: n }, (_, i) => ({ args: { key: key(i + 1) } })),
      readContract: async ({ args }: { args: [string] }) => {
        reads++; onRead?.();
        const i = Number(BigInt(args[0]));
        return { customer: "0x" + String(i % 3).repeat(40), amount: 5_000_000n, anchoredAt: 1_000n, paidAt: i % 2 ? 1_000n + 86_400n : 0n, paidVia: i % 2 ? 1 : 0, disputed: false, ...over(i) };
      },
    };
  }
  it("reads each invoice's outcome", async () => {
    const r = await loadSupplierRecord(fake(4) as never, "0x" + "5".repeat(40) as never, ISSUER, 0n);
    expect(r).toMatchObject({ issued: 4, paid: 2, open: 2, partial: false, avgDaysToPay: 1 });
  });
  it("reads only the newest 200 and says so", async () => {
    const c = fake(250);
    const r = await loadSupplierRecord(c as never, "0x" + "5".repeat(40) as never, ISSUER, 0n);
    expect(r.issued).toBe(200);
    expect(r.partial).toBe(true);
    expect(c.reads()).toBe(200);
  });
  it("also counts invoices sent through the post-quantum lane, which emit no EVM logs", async () => {
    const { encodeFunctionData, keccak256, parseAbi, stringToBytes } = await import("viem");
    const abi = parseAbi(["function anchor(bytes32 invoiceId, address customer, bytes32 invoiceHash, uint128 amount, string ciphertextURI, bytes sig)"]);
    const data = encodeFunctionData({ abi, functionName: "anchor", args: [keccak256(stringToBytes("PQ-1")), ("0x" + "5".repeat(40)) as never, ("0x" + "1".repeat(32 * 2)) as never, 1n, "u", "0x00"] });
    const issuer = ("0x" + "9".repeat(40)) as never;
    const c = fake(0);
    c.getContractEvents = async () => [];
    const reads: string[] = [];
    c.readContract = (async ({ args }: { args: [string] }) => { reads.push(args[0]); return { customer: "0x" + "5".repeat(40), amount: 1n, anchoredAt: 1_000n, paidAt: 0n, paidVia: 0, disputed: false }; }) as never;
    const crossVm = async () => ({ scannedTo: 9, calls: [
      { height: 1, txHash: "T", sender: "0x" + "9".repeat(40), data },
      { height: 2, txHash: "U", sender: "0x" + "8".repeat(40), data }, // someone else's invoice
    ] });
    const r = await loadSupplierRecord(c as never, "0x" + "5".repeat(40) as never, issuer, 0n, crossVm);
    expect(r.issued).toBe(1);
    expect(reads).toHaveLength(1);
  });
  it("a failing post-quantum-lane search rejects instead of reporting a shorter history", async () => {
    const c = fake(1);
    await expect(loadSupplierRecord(c as never, "0x" + "5".repeat(40) as never, ISSUER, 0n, async () => { throw new Error("search down"); })).rejects.toThrow("search down");
  });
  it("skips keys that turn out not to exist", async () => {
    const r = await loadSupplierRecord(fake(3, (i) => (i === 2 ? { anchoredAt: 0n } : {})) as never, "0x" + "5".repeat(40) as never, ISSUER, 0n);
    expect(r.issued).toBe(2);
  });
  it("an RPC failure rejects instead of reporting an empty history", async () => {
    await expect(loadSupplierRecord(fake(2, () => ({}), () => { throw new Error("rpc"); }) as never, "0x" + "5".repeat(40) as never, ISSUER, 0n)).rejects.toThrow("rpc");
  });
});
