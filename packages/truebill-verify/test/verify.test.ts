import { describe, expect, it } from "vitest";
import { verifyInvoice } from "../src/index.js";
import { viemChainReader } from "../src/viem.js";
import { businessRegistryReadAbi, invoiceAnchorReadAbi } from "../src/abi.js";
import { businessRegistryAbi } from "../../../app/src/abi/businessRegistry";
import { invoiceAnchorAbi } from "../../../app/src/abi/invoiceAnchor";
import { CUSTOMER, ISSUER, fakeViemClient, goodAnchor, goodBusiness, makeInvoice, scenarios, worldReader } from "../src/testing.js";
import { openInvoice } from "truebill-envelope";
import { customerKeys } from "../src/testing.js";

const failedIds = (r: Awaited<ReturnType<typeof verifyInvoice>>) => r.checks.filter((c) => !c.passed).map((c) => c.id);
const REGISTRY = "0x5555555555555555555555555555555555555555";
const ANCHOR = "0x6666666666666666666666666666666666666666";

describe.each([
  ["direct ChainReader", (s: ReturnType<typeof scenarios>[number]) => worldReader(s.world)],
  ["viem adapter", (s: ReturnType<typeof scenarios>[number]) => viemChainReader(fakeViemClient(s.world), REGISTRY, ANCHOR)],
])("six checks via %s", (_label, readerFor) => {
  for (const sc of scenarios()) {
    it(sc.name, async () => {
      // The invoice goes through a real seal -> open round trip first, as for a customer or agent.
      const opened = openInvoice({ envelope: sc.envelope, keys: customerKeys.seal });
      const r = await verifyInvoice({ invoice: opened.invoice, signature: opened.signature, openerAddress: sc.opener, chain: readerFor(sc), maxTotal: sc.maxTotal });
      expect(failedIds(r)).toEqual(sc.failed);
      expect(r.verified).toBe(sc.failed.length === 0);
      expect(r.checks.map((c) => c.id)).toEqual([1, 2, 3, 4, 5, 6]);
    });
  }
});

describe("verifyInvoice details", () => {
  it("reports context for display", async () => {
    const inv = makeInvoice();
    const s = scenarios()[0]!;
    const r = await verifyInvoice({ invoice: s.invoice, signature: s.signature, openerAddress: CUSTOMER, chain: worldReader({ business: goodBusiness(), anchor: goodAnchor(s.invoice) }) });
    void inv;
    expect(r.context).toMatchObject({ issuerName: "Acme Supplies", paid: false, disputed: false });
  });

  it("tamper messages are plain English", async () => {
    const sc = scenarios().find((s) => s.name.startsWith("record differs"))!;
    const r = await verifyInvoice({ invoice: sc.invoice, signature: sc.signature, openerAddress: sc.opener, chain: worldReader(sc.world) });
    expect(r.checks[2]!.message).toMatch(/changed since/);
  });

  it("non-EVM issuer cannot be confirmed", async () => {
    const inv = makeInvoice({ issuer: "qor1" + "q".repeat(38) });
    const r = await verifyInvoice({ invoice: inv, signature: new Uint8Array(), openerAddress: CUSTOMER, chain: worldReader({ business: goodBusiness(), anchor: goodAnchor(inv) }) });
    expect(failedIds(r)).toContain(1);
  });

  it("empty and garbage-length signatures fail check 2 without throwing", async () => {
    const inv = makeInvoice();
    for (const sig of [new Uint8Array(), new Uint8Array(10)]) {
      const r = await verifyInvoice({ invoice: inv, signature: sig, openerAddress: CUSTOMER, chain: worldReader({ business: goodBusiness(), anchor: goodAnchor(inv) }) });
      expect(failedIds(r)).toEqual([2]);
    }
    void ISSUER;
  });
});

describe("public verification (no opener)", () => {
  const run = async (name: string) => {
    const sc = scenarios().find((x) => x.name.startsWith(name))!;
    return verifyInvoice({ invoice: sc.invoice, signature: sc.signature, chain: worldReader(sc.world) });
  };
  it("check 5 is skipped, not failed, and a genuine invoice is verified", async () => {
    const r = await run("genuine invoice");
    expect(r.verified).toBe(true);
    expect(r.checks[4]).toMatchObject({ id: 5, passed: true, skipped: true });
    expect(r.checks.filter((c) => c.skipped)).toHaveLength(1);
  });
  it("it addressed-to-someone-else scenario passes publicly (nobody is 'the opener')", async () => {
    expect((await run("addressed to someone else")).verified).toBe(true);
  });
  it("every other check still bites: tampered, impersonation, pending payout, paid", async () => {
    for (const [name, failed] of [["record differs", [3]], ["signed by a different key", [2]], ["pending payout", [4]], ["already paid", [6]], ["issuer not registered", [1, 2, 4]]] as const) {
      const r = await run(name);
      expect(r.checks.filter((c) => !c.passed).map((c) => c.id)).toEqual(failed);
      expect(r.verified).toBe(false);
    }
  });
});

describe("inconclusive marks read errors, not verdicts", () => {
  const run = async (name: string) => {
    const sc = scenarios().find((x) => x.name.startsWith(name))!;
    const r = await verifyInvoice({ invoice: sc.invoice, signature: sc.signature, openerAddress: sc.opener, chain: worldReader(sc.world) });
    return r.checks.filter((c) => c.inconclusive).map((c) => c.id);
  };
  it("registry unreadable -> 1, 2, 4", async () => expect(await run("registry unreadable")).toEqual([1, 2, 4]));
  it("anchor unreadable -> 3, 6", async () => expect(await run("anchor unreadable")).toEqual([3, 6]));
  it("a real verdict is never inconclusive (never anchored, tampered, impersonation)", async () => {
    expect(await run("never anchored")).toEqual([]);
    expect(await run("record differs")).toEqual([]);
    expect(await run("signed by a different key")).toEqual([]);
  });
});

describe("ABI fragments used by the shared adapter match the contracts", () => {
  const pick = (abi: readonly { type: string; name?: string }[], names: string[]) => abi.filter((e) => e.type === "function" && names.includes(e.name!));
  it("BusinessRegistry.getBusiness", () => expect(businessRegistryReadAbi).toEqual(pick(businessRegistryAbi, ["getBusiness"])));
  it("InvoiceAnchor.invoiceKey / getInvoice", () => expect(invoiceAnchorReadAbi).toEqual(pick(invoiceAnchorAbi, ["invoiceKey", "getInvoice"])));
});
