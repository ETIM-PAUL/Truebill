import { describe, expect, it } from "vitest";
import { encodeFunctionData, keccak256, parseAbi, stringToBytes, type Hex } from "viem";
import { anchorsFromCalls, invoiceKeyOf, registrationsFromCalls } from "../src/crossvm.js";
import { viemBusinessDirectory } from "../src/viem.js";
import { fakeViemClient, scenarios } from "../src/testing.js";

const ISSUER = "0x" + "a1".repeat(20);
const CUSTOMER = "0x" + "c2".repeat(20);
const anchorAbi = parseAbi(["function anchor(bytes32 invoiceId, address customer, bytes32 invoiceHash, uint128 amount, string ciphertextURI, bytes sig)"]);
const registerAbi = parseAbi(["function register(string name, bytes mldsaPubKey, bytes mlkemPubKey, address payout, bytes sig)"]);
const id32 = keccak256(stringToBytes("INV-1"));
const anchorData = encodeFunctionData({ abi: anchorAbi, functionName: "anchor", args: [id32, CUSTOMER as Hex, ("0x" + "11".repeat(32)) as Hex, 25_000_000n, "https://store.example/e/abc", "0x1234"] });
const registerData = encodeFunctionData({ abi: registerAbi, functionName: "register", args: ["Acme Supplies", "0x01", "0x02", ISSUER as Hex, "0x03"] });

describe("anchorsFromCalls", () => {
  it("recovers what InvoiceAnchored would have said, including the contract's own key", () => {
    const [a] = anchorsFromCalls([{ height: 7, txHash: "T", sender: ISSUER, data: anchorData }]);
    expect(a).toEqual({ key: invoiceKeyOf(ISSUER, id32), issuer: ISSUER, customer: CUSTOMER, ciphertextURI: "https://store.example/e/abc", amount: 25_000_000n, height: 7, txHash: "T" });
  });
  it("the key matches the one the real contract adapter computes for the same issuer and id", async () => {
    // fakeViemClient answers invoiceKey the way the contract does (keccak256 of abi.encode(issuer, id)).
    const sc = scenarios()[0]!;
    const k = await (fakeViemClient(sc.world).readContract as (a: unknown) => Promise<Hex>)({ functionName: "invoiceKey", args: [ISSUER, id32] });
    expect(invoiceKeyOf(ISSUER, id32)).toBe(k);
  });
  it("ignores other calls and garbage instead of throwing", () => {
    expect(anchorsFromCalls([
      { height: 1, txHash: "a", sender: ISSUER, data: registerData },
      { height: 2, txHash: "b", sender: ISSUER, data: "0xdeadbeef" },
      { height: 3, txHash: "c", sender: ISSUER, data: "0x" },
      { height: 4, txHash: "d", sender: ISSUER, data: anchorData.slice(0, 60) },
    ])).toEqual([]);
  });
  it("keeps order and several anchors", () => {
    const calls = [1, 2, 3].map((h) => ({ height: h, txHash: `t${h}`, sender: ISSUER, data: anchorData }));
    expect(anchorsFromCalls(calls).map((a) => a.height)).toEqual([1, 2, 3]);
  });
});

describe("registrationsFromCalls", () => {
  it("recovers the account and name", () => {
    expect(registrationsFromCalls([{ height: 5, txHash: "T", sender: ISSUER, data: registerData }, { height: 6, txHash: "U", sender: ISSUER, data: anchorData }])).toEqual([{ account: ISSUER, name: "Acme Supplies", height: 5 }]);
  });
});

describe("viemBusinessDirectory with cross-VM registrations", () => {
  const client = (logs: { args: { account: string; name: string } }[] = []) => ({ getBlockNumber: async () => 100n, getLogs: async () => logs });
  it("merges EVM-lane and post-quantum-lane registrations", async () => {
    const seen: [string, number][] = [];
    const d = viemBusinessDirectory(client([{ args: { account: "0x" + "01".repeat(20), name: "Classic Co" } }]) as never, "0x" + "55".repeat(20) as never, 0n, async (c, from) => {
      seen.push([c, from]);
      return { calls: [{ height: 50, txHash: "T", sender: ISSUER, data: registerData }], scannedTo: 100 };
    });
    expect((await d.list()).map((e) => e.name).sort()).toEqual(["Acme Supplies", "Classic Co"]);
    expect(seen).toEqual([["0x" + "55".repeat(20), 0]]);
    await d.list();
    expect(seen).toHaveLength(2);
    expect(seen[1]![1]).toBe(101); // resumes after what it already read
  });
  it("a failing cross-VM search rejects, so a look-alike check reports 'unknown' instead of 'none found'", async () => {
    const d = viemBusinessDirectory(client() as never, "0x" + "55".repeat(20) as never, 0n, async () => { throw new Error("search down"); });
    await expect(d.list()).rejects.toThrow("search down");
  });
});
