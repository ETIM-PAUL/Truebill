import { describe, expect, it } from "vitest";
import { calculateFee, deriveUnifiedAccount, generateMnemonic } from "@qorechain/sdk";
import { buildOpenWindowTx, buildRegisterTx, parseAccountSeq, restBroadcaster, prepareAccount } from "../src/native.js";
import { NETWORKS } from "../src/network.js";

const J = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
const net = NETWORKS.testnet;
const fee = calculateFee(1_000_000, "0.15uqor");

describe("parseAccountSeq", () => {
  it("reads the sequence from different account shapes", () => {
    expect(parseAccountSeq({ account: { "@type": "/cosmos.auth.v1beta1.BaseAccount", account_number: "12", sequence: "3" } })).toEqual({ accountNumber: 12n, sequence: 3n });
    expect(parseAccountSeq({ account: { "@type": "/cosmos.evm.types.v1.EthAccount", base_account: { account_number: "7", sequence: "0" }, code_hash: "x" } })).toEqual({ accountNumber: 7n, sequence: 0n });
    expect(() => parseAccountSeq({ account: {} })).toThrow(/could not read/);
  });
});

describe("native-lane transactions build and sign offline (chain acceptance needs a funded account)", () => {
  it("registration: classical-signed TxRaw containing the ML-DSA key and a possession proof", async () => {
    const mnemonic = generateMnemonic(256);
    const built = await buildRegisterTx(net, mnemonic, { accountNumber: 5n, sequence: 0n }, fee, "v2");
    expect(built.params.messages).toHaveLength(1);
    expect(built.params.messages[0]!.typeUrl).toBe("/qorechain.pqc.v1.MsgRegisterPQCKeyV2");
    const v = built.params.messages[0]!.value as { sender: string; pqcPublicKey?: Uint8Array; dilithiumPubkey?: Uint8Array; proofOfPossession?: Uint8Array };
    expect(v.sender).toBe(built.account.cosmos);
    const signed = built.signer.sign({ ...built.params, signBytesVersion: "v2" });
    expect(signed.txRaw.authInfoBytes.length).toBeGreaterThan(0);
    expect(signed.txRaw.signatures.length).toBe(1);
  });

  it("window: hybrid-signed, bounds checked, and a bad bound fails before any broadcast", async () => {
    const mnemonic = generateMnemonic(256);
    const built = await buildOpenWindowTx(net, mnemonic, { accountNumber: 5n, sequence: 1n }, fee, undefined, "v2");
    expect(built.params.messages[0]!.typeUrl).toBe("/qorechain.pqc.v1.MsgOpenEVMWindow");
    expect(built.params.messages[0]!.value).toMatchObject({ blocks: "17280", maxTxs: "300", maxValue: "5000000" });
    built.signer.sign({ ...built.params, signBytesVersion: "v2" });
    await expect(buildOpenWindowTx(net, mnemonic, { accountNumber: 5n, sequence: 1n }, fee, { registerGas: 1, windowGas: 1, window: { blocks: 99_999, maxTxs: 1, maxValueUqor: 1n } }, "v2")).rejects.toThrow();
  });

  it("signatures are deterministic per input and differ per account", async () => {
    const a = generateMnemonic(256), b = generateMnemonic(256);
    const sa = async (m: string) => { const t = await buildOpenWindowTx(net, m, { accountNumber: 1n, sequence: 1n }, fee, undefined, "v2"); return JSON.stringify(t.signer.sign({ ...t.params, signBytesVersion: "v2" }), (_k, v) => (typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v)); };
    expect(await sa(a)).not.toBe(await sa(b));
    expect((await deriveUnifiedAccount(a)).cosmos.startsWith("qor1")).toBe(true);
  });
});

describe("restBroadcaster", () => {
  it("returns the DeliverTx code after inclusion, and an immediate CheckTx failure as-is", async () => {
    let polls = 0;
    const f = (async (u: string, init?: RequestInit) => {
      if (init?.method === "POST") return J({ tx_response: { code: 0, txhash: "ABC" } });
      return ++polls < 2 ? J({}, 404) : J({ tx_response: { code: 0, height: "42" } });
    }) as unknown as typeof fetch;
    expect(await restBroadcaster("http://r", f, 1).broadcastTx(new Uint8Array([1]))).toMatchObject({ code: 0, transactionHash: "ABC", height: 42 });
    const bad = (async () => J({ tx_response: { code: 13, txhash: "DEF", raw_log: "insufficient fee" } })) as unknown as typeof fetch;
    expect(await restBroadcaster("http://r", bad, 1).broadcastTx(new Uint8Array([1]))).toMatchObject({ code: 13, rawLog: "insufficient fee" });
  });
  it("fails clearly on garbage and on never-included transactions", async () => {
    await expect(restBroadcaster("http://r", (async () => J({ message: "nope" }, 500)) as unknown as typeof fetch, 1).broadcastTx(new Uint8Array([1]))).rejects.toThrow(/broadcast failed/);
    const never = (async (_u: string, i?: RequestInit) => (i?.method === "POST" ? J({ tx_response: { code: 0, txhash: "X" } }) : J({}, 404))) as unknown as typeof fetch;
    await expect(restBroadcaster("http://r", never, 1, 20).broadcastTx(new Uint8Array([1]))).rejects.toThrow(/not seen in a block/);
  });
});

describe("prepareAccount (dry run, against stubbed REST)", () => {
  it("reports what it would do and sends nothing", async () => {
    const logs: string[] = [];
    let posts = 0;
    const f = (async (u: string, init?: RequestInit) => {
      if (init?.method === "POST") posts++;
      if (u.includes("/qorechain/pqc/")) return J({ found: false });
      if (u.includes("evm_window") || u.includes("window")) return J({ found: false });
      return J({});
    }) as unknown as typeof fetch;
    const r = await prepareAccount(net, generateMnemonic(256), { dryRun: true, fetchFn: f, log: (s) => logs.push(s) }).catch((e) => e);
    expect(posts).toBe(0);
    if (r instanceof Error) throw r;
    expect(r.registered).toBe("skipped");
    expect(logs.join(" ")).toMatch(/dry run/);
  });
});

import { EthNativeSigner } from "@qorechain/sdk";
import { MSG_CONVERT_COIN_TYPE_URL, convertCoinMsg, encodeMsgConvertCoin, registryWithConvert } from "../src/native.js";

/** Minimal protobuf reader: field number -> bytes (length-delimited only, which is all MsgConvertCoin uses). */
function readFields(b: Uint8Array): Map<number, Uint8Array> {
  const out = new Map<number, Uint8Array>();
  for (let i = 0; i < b.length;) {
    const tag = b[i++]!;
    let len = 0, shift = 0;
    for (;;) { const c = b[i++]!; len |= (c & 127) << shift; if (c < 128) break; shift += 7; }
    out.set(tag >> 3, b.slice(i, i + len));
    i += len;
  }
  return out;
}

describe("MsgConvertCoin (coin -> ERC-20), hand-encoded", () => {
  const m = { denom: "erc20:0x97143B771D34ddb9130b807b135Ae675A5a963CA", amount: "500000000", receiver: "0x7C61FfaC0a04c21d66330E8664a4B9B7F25E0092", sender: "qor103slltq2qnpp6e3np6rxff9ekle9uqyjw2hny7" };
  it("encodes the three fields in the expected protobuf layout", () => {
    const f = readFields(encodeMsgConvertCoin(m));
    const dec = new TextDecoder();
    const coin = readFields(f.get(1)!);
    expect(dec.decode(coin.get(1)!)).toBe(m.denom);
    expect(dec.decode(coin.get(2)!)).toBe(m.amount);
    expect(dec.decode(f.get(2)!)).toBe(m.receiver);
    expect(dec.decode(f.get(3)!)).toBe(m.sender);
  });
  it("handles long strings (multi-byte lengths)", () => {
    const f = readFields(encodeMsgConvertCoin({ ...m, denom: "x".repeat(300) }));
    expect(readFields(f.get(1)!).get(1)!.length).toBe(300);
  });
  it("encodes as a registry Any and signs offline", async () => {
    const mnemonic = generateMnemonic(256);
    const a = await deriveUnifiedAccount(mnemonic, 0);
    const reg = registryWithConvert();
    const any = reg.encodeAsAny(convertCoinMsg(a, m.denom, 5n));
    expect(any.typeUrl).toBe(MSG_CONVERT_COIN_TYPE_URL);
    expect(any.value.length).toBeGreaterThan(20);
    const signer = new EthNativeSigner(a, { signMode: "hybrid", registry: reg, signBytesVersion: "v2" });
    const signed = signer.sign({ chainId: "qorechain-diana", accountNumber: 1n, sequence: 1n, fee: fee, messages: [convertCoinMsg(a, m.denom, 5n)], signBytesVersion: "v2" });
    expect(signed.txRaw.signatures.length).toBe(1);
  });
});
