import { describe, expect, it } from "vitest";
import { listCrossVmCalls, parseCrossVmCalls, toBase64 } from "../src/index.js";

const CONTRACT = "0xa6557a36aa465131daba69f91a6023bfde98693b";
// qor1… and 0x… for the same 20 bytes (from a real testnet account)
const SENDER_BECH = "qor1456xpk4p6y824gkrdusnt905rud9k3u3280cg9";
const SENDER_HEX = "0xad3460daa1d10eaaa2c36f213595f41f1a5b4791";
const b64 = toBase64(Uint8Array.from([0x63, 0x89, 0x09, 0x14, 1, 2, 3]));

const msg = (over: object = {}) => ({ "@type": "/qorechain.crossvm.v1.MsgCrossVMCall", sender: SENDER_BECH, target_vm: "evm", target_contract: CONTRACT, payload: b64, ...over });
const page = (txs: object[][], codes: number[] = [], total = txs.length) => ({
  txs: txs.map((messages) => ({ body: { messages } })),
  tx_responses: txs.map((_, i) => ({ code: codes[i] ?? 0, height: String(100 + i), txhash: `HASH${i}` })),
  total: String(total),
});

describe("parseCrossVmCalls", () => {
  it("reads the caller as a 0x address and the calldata as hex", () => {
    expect(parseCrossVmCalls(page([[msg()]]), CONTRACT)).toEqual([{ height: 100, txHash: "HASH0", sender: SENDER_HEX, data: "0x63890914010203" }]);
  });
  it("skips failed transactions, other contracts, other VMs and other message types", () => {
    const p = page([[msg()], [msg()], [msg({ target_contract: "0x" + "9".repeat(40) })], [msg({ target_vm: "cosmwasm" })], [msg({ "@type": "/cosmos.bank.v1beta1.MsgSend" })]], [5, 0, 0, 0, 0]);
    expect(parseCrossVmCalls(p, CONTRACT).map((c) => c.txHash)).toEqual(["HASH1"]);
  });
  it("matches the contract address case-insensitively", () => {
    expect(parseCrossVmCalls(page([[msg({ target_contract: CONTRACT.toUpperCase().replace("0X", "0x") })]]), CONTRACT)).toHaveLength(1);
  });
  it("returns every matching message of an atomic multi-call transaction", () => {
    expect(parseCrossVmCalls(page([[msg(), msg()]]), CONTRACT)).toHaveLength(2);
  });
  it("copes with an empty or malformed response", () => {
    expect(parseCrossVmCalls({}, CONTRACT)).toEqual([]);
    expect(parseCrossVmCalls(null as never, CONTRACT)).toEqual([]);
  });
});

describe("listCrossVmCalls", () => {
  const net = { rest: "http://rest" };
  function server(pages: object[], head = 500) {
    const urls: string[] = [];
    const f = (async (url: string) => {
      urls.push(url);
      if (url.includes("/blocks/latest")) return new Response(JSON.stringify({ block: { header: { height: String(head) } } }));
      const n = Number(new URL(url).searchParams.get("page"));
      return new Response(JSON.stringify(pages[n - 1] ?? { txs: [], tx_responses: [], total: "0" }));
    }) as unknown as typeof fetch;
    return { f, urls };
  }

  it("reads the head first, searches up to it, and reports it as scanned", async () => {
    const s = server([page([[msg()]])]);
    const r = await listCrossVmCalls(net, CONTRACT.toUpperCase().replace("0X", "0x"), { fromHeight: 90, fetchFn: s.f });
    expect(r.scannedTo).toBe(500);
    expect(r.calls).toHaveLength(1);
    expect(new URL(s.urls[1]!).searchParams.get("query")).toBe(`crossvm_request.target_contract='${CONTRACT}' AND tx.height>=90 AND tx.height<=500`);
  });
  it("pages through a large result", async () => {
    const full = (n: number) => ({ txs: Array.from({ length: 100 }, () => ({ body: { messages: [msg()] } })), tx_responses: Array.from({ length: 100 }, (_, i) => ({ code: 0, height: String(n), txhash: `H${n}-${i}` })), total: "230" });
    const s = server([full(1), full(2), page([[msg()], [msg()], [msg()]], [], 230)]);
    const r = await listCrossVmCalls(net, CONTRACT, { fetchFn: s.f });
    expect(r.calls).toHaveLength(203);
    expect(s.urls.filter((u) => u.includes("/txs?"))).toHaveLength(3);
  });
  it("nothing to scan when the start is past the head", async () => {
    const s = server([], 50);
    expect(await listCrossVmCalls(net, CONTRACT, { fromHeight: 51, fetchFn: s.f })).toEqual({ calls: [], scannedTo: 50 });
    expect(s.urls).toHaveLength(1);
  });
  it("a failing search throws instead of returning a false 'nothing found'", async () => {
    const f = (async (url: string) => (url.includes("/blocks/latest") ? new Response(JSON.stringify({ block: { header: { height: "9" } } })) : new Response(JSON.stringify({ message: "boom" }), { status: 500 }))) as unknown as typeof fetch;
    await expect(listCrossVmCalls(net, CONTRACT, { fetchFn: f })).rejects.toThrow(/transaction search failed \(500: boom\)/);
  });
  it("a failing head read throws", async () => {
    await expect(listCrossVmCalls(net, CONTRACT, { fetchFn: (async () => new Response("x", { status: 502 })) as unknown as typeof fetch })).rejects.toThrow(/latest block/);
  });
});
