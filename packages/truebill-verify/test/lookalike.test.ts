import { describe, expect, it } from "vitest";
import { assessName, findLookalikes, nameSkeleton, needsAttention, verifyInvoice, type Lookalike } from "../src/index.js";
import { viemBusinessDirectory, viemChainReader } from "../src/viem.js";
import { CUSTOMER, fakeViemClient, goodAnchor, goodBusiness, scenarios, worldReader } from "../src/testing.js";

const A = "0x" + "a".repeat(40);
const B = "0x" + "b".repeat(40);
const C = "0x" + "c".repeat(40);

describe("nameSkeleton", () => {
  it.each([
    ["Acme Supplies", "Acme  Supplies."],
    ["Acme Supplies", "ACME SUPPLIES Ltd"],
    ["Acme Supplies", "Acme Supplies, Inc."],
    ["Acme Supplies", "Acmé Supplies"],
    ["Acme Supplies", "Acme Suppiies"], // I for l is covered by the digit/pipe map only when typed as 1; "i" stays distinct, see below
  ])("%s vs %s", (a, b) => {
    // The last case is deliberately NOT equal: one typo apart is "similar", not "same".
    if (b === "Acme Suppiies") expect(nameSkeleton(a)).not.toBe(nameSkeleton(b));
    else expect(nameSkeleton(a)).toBe(nameSkeleton(b));
  });

  it("sees through homoglyphs and look-alike digits", () => {
    expect(nameSkeleton("Acme Supplies")).toBe(nameSkeleton("Acme Supp1ies")); // 1 for l
    expect(nameSkeleton("Acme Supplies")).toBe(nameSkeleton("Асme Supplies")); // Cyrillic А and с
    expect(nameSkeleton("Acme Supplies")).toBe(nameSkeleton("Ac​me Supplies")); // zero-width space
    expect(nameSkeleton("Acme")).toBe(nameSkeleton("Acrne")); // rn reads as m
  });

  it("keeps genuinely different businesses apart", () => {
    expect(nameSkeleton("Acme Supplies")).not.toBe(nameSkeleton("Apex Supplies"));
    expect(nameSkeleton("Northwind Traders")).not.toBe(nameSkeleton("Contoso"));
  });
});

describe("findLookalikes", () => {
  const all = [
    { account: A, name: "Acme Supplies" },
    { account: B, name: "ACME SUPPLIES LLC" },
    { account: C, name: "Acme Suplies" },
    { account: "0x" + "d".repeat(40), name: "Contoso" },
  ];
  it("finds identical-looking and one-typo names, never the subject itself", () => {
    const hits = findLookalikes(all[0]!, all);
    expect(hits.map((h) => [h.account, h.kind])).toEqual([[B, "same"], [C, "similar"]]);
  });
  it("compares addresses case-insensitively", () => {
    expect(findLookalikes({ account: A.toUpperCase().replace("0X", "0x"), name: "Acme Supplies" }, all).map((h) => h.account)).toEqual([B, C]);
  });
  it("does not fuzzy-match short names", () => {
    expect(findLookalikes({ account: A, name: "Zed" }, [{ account: B, name: "Zeb" }])).toEqual([]);
    expect(findLookalikes({ account: A, name: "Zed" }, [{ account: B, name: "zed" }]).map((h) => h.kind)).toEqual(["same"]);
  });
  it("returns nothing for names that reduce to nothing", () => {
    expect(findLookalikes({ account: A, name: "..." }, [{ account: B, name: "---" }])).toEqual([]);
  });
});

const L = (account: string, name: string, verified: boolean, kind: Lookalike["kind"] = "same"): Lookalike => ({ account, name, verified, kind });

describe("assessName", () => {
  it("verified and alone is clear", () => expect(assessName({ name: "Acme", verified: true, lookalikes: [] }).status).toBe("clear"));
  it("unverified and alone is only a claim", () => {
    const a = assessName({ name: "Acme", verified: false, lookalikes: [] });
    expect(a.status).toBe("unverified");
    expect(needsAttention(a.status)).toBe(false);
  });
  it("unverified next to a verified namesake is an impersonation", () => {
    const a = assessName({ name: "Acme Supplies", verified: false, lookalikes: [L(A, "Acme Supplies", true)] });
    expect(a.status).toBe("impersonation");
    expect(a.detail).toMatch(/impersonation/);
    expect(needsAttention(a.status)).toBe(true);
  });
  it("the verified one is clear even with unverified copycats", () => {
    expect(assessName({ name: "Acme Supplies", verified: true, lookalikes: [L(B, "Acme Supplies", false)] }).status).toBe("clear");
  });
  it("two verified namesakes need a look", () => expect(assessName({ name: "Acme", verified: true, lookalikes: [L(B, "Acme", true)] }).status).toBe("shared-verified"));
  it("a shared name with nobody verified needs a look", () => {
    const a = assessName({ name: "Acme Supplies", verified: false, lookalikes: [L(B, "Acme Supplies", false), L(C, "Acme Suplies", false, "similar")] });
    expect(a.status).toBe("shared");
    expect(a.detail).toMatch(/2 other registered businesses/);
  });
  it("an unfinished search is never read as 'none found'", () => expect(assessName({ name: "Acme", verified: true, lookalikes: undefined, unknown: true }).status).toBe("unknown"));
});

describe("verifyInvoice context", () => {
  const sc = scenarios()[0]!;
  const run = (chain: Parameters<typeof verifyInvoice>[0]["chain"]) => verifyInvoice({ invoice: sc.invoice, signature: sc.signature, openerAddress: CUSTOMER, chain });

  it("a reader without look-alike support leaves the context silent", async () => {
    const r = await run(worldReader(sc.world));
    expect(r.context.lookalikes).toBeUndefined();
    expect(r.context.lookalikesUnknown).toBeUndefined();
  });
  it("reports look-alikes and the sender's badge, and the six checks are unchanged", async () => {
    const chain = { ...worldReader(sc.world), findLookalikes: async () => [L(B, "Acme Supplies", true)] };
    const r = await run({ ...chain, getBusiness: async () => ({ ...goodBusiness(), verified: false }) });
    expect(r.verified).toBe(true);
    expect(r.context.lookalikes).toHaveLength(1);
    expect(r.context.issuerVerified).toBe(false);
  });
  it("a failing search is reported as unknown, never as empty", async () => {
    const r = await run({ ...worldReader(sc.world), findLookalikes: async () => { throw new Error("rpc"); } });
    expect(r.verified).toBe(true);
    expect(r.context.lookalikesUnknown).toBe(true);
    expect(r.context.lookalikes).toBeUndefined();
  });
  it("does not search for an unregistered sender", async () => {
    let called = false;
    const r = await run({ ...worldReader({ ...sc.world, business: { ...goodBusiness(), registered: false } }), findLookalikes: async () => { called = true; return []; } });
    expect(called).toBe(false);
    expect(r.context.lookalikes).toBeUndefined();
    void goodAnchor;
  });
});

describe("viemBusinessDirectory", () => {
  const ev = (account: string, name: string) => ({ args: { account, name } });
  function client(logs: Record<string, ReturnType<typeof ev>[]>, head = 25_000n) {
    const calls: [bigint, bigint][] = [];
    let failOnce = false;
    return {
      calls,
      failNext() { failOnce = true; },
      getBlockNumber: async () => head,
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        if (failOnce) { failOnce = false; throw new Error("rpc"); }
        calls.push([fromBlock, toBlock]);
        return logs[String(fromBlock)] ?? [];
      },
    };
  }

  it("scans in windows under the RPC's 10,000-block limit", async () => {
    const c = client({ "100": [ev(A, "Acme Supplies")], "9100": [ev(B, "Acme Supplies")] });
    const d = viemBusinessDirectory(c as never, A as never, 100n);
    expect((await d.list()).map((e) => e.name)).toEqual(["Acme Supplies", "Acme Supplies"]);
    expect(c.calls.every(([f, t]) => t - f < 10_000n)).toBe(true);
    expect(c.calls[0]![0]).toBe(100n);
    expect(c.calls.at(-1)![1]).toBe(25_000n);
  });
  it("reads only new blocks the second time", async () => {
    const c = client({});
    const d = viemBusinessDirectory(c as never, A as never, 0n);
    await d.list();
    const n = c.calls.length;
    await d.list();
    expect(c.calls.length).toBe(n);
  });
  it("retries from the failed window instead of skipping it", async () => {
    const c = client({ "0": [ev(A, "Acme Supplies")] });
    const d = viemBusinessDirectory(c as never, A as never, 0n);
    c.failNext();
    await expect(d.list()).rejects.toThrow("rpc");
    expect((await d.list()).map((e) => e.account)).toEqual([A]);
  });
  it("concurrent callers share one scan", async () => {
    const c = client({});
    const d = viemBusinessDirectory(c as never, A as never, 0n);
    await Promise.all([d.list(), d.list(), d.list()]);
    expect(c.calls.length).toBe(3); // 25,000 blocks = 3 windows, once
  });
});

describe("viemChainReader with a directory", () => {
  it("returns look-alikes with their verified flag read from the registry", async () => {
    const sc = scenarios()[0]!;
    const base = fakeViemClient(sc.world);
    const client = {
      readContract: (async (a: { functionName: string; args: readonly unknown[] }) => {
        const r = await (base.readContract as (x: unknown) => Promise<unknown>)(a);
        if (a.functionName === "getBusiness" && String(a.args[0]).toLowerCase() === B) {
          const t = r as unknown[]; return [t[0], t[1], true, t[3]]; // the namesake at B is verified
        }
        return r;
      }) as never,
    };
    const dir = { list: async () => [{ account: A, name: "Acme Supplies" }, { account: B, name: "Acme Supplies" }, { account: C, name: "Contoso" }] };
    const reader = viemChainReader(client, "0x" + "5".repeat(40) as never, "0x" + "6".repeat(40) as never, dir);
    expect(await reader.findLookalikes!(A, "Acme Supplies")).toEqual([{ account: B, name: "Acme Supplies", kind: "same", verified: true }]);
    expect((await reader.getBusiness(A)).verified).toBe(false);
  });
  it("without a directory there is no look-alike search", () => {
    const sc = scenarios()[0]!;
    expect(viemChainReader(fakeViemClient(sc.world), A as never, B as never).findLookalikes).toBeUndefined();
  });
});
