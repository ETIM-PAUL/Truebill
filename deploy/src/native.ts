/**
 * Native-lane steps an account needs before it can send EVM transactions on QoreChain:
 *   1. register its ML-DSA-87 key (MsgRegisterPQCKeyV2, classically signed: the one bootstrap-exempt message), then
 *   2. open an EVM authorisation window (MsgOpenEVMWindow, hybrid-signed).
 * Everything here is built from the official SDK. Broadcasting needs a funded account on the real chain.
 */
import { Registry } from "@cosmjs/proto-signing";
import {
  EthNativeSigner, qorechainRegistryTypes, buildRegisterPqcKeyMsg, calculateFee, deriveUnifiedAccount, fetchEvmWindow, fetchPqcStatus,
  openEvmWindowMsg, recommendedGasPriceUqor, signProofOfPossession, type EthBroadcaster, type EthTxParams, type UnifiedAccount,
} from "@qorechain/sdk";
import type { Net } from "./network.js";

type Fetch = typeof fetch;

export interface AccountSeq {
  accountNumber: bigint;
  sequence: bigint;
}

/** Finds account_number and sequence anywhere in a REST account response (the shape differs between account types). */
export function parseAccountSeq(body: unknown): AccountSeq {
  const find = (o: unknown, key: string): string | undefined => {
    if (!o || typeof o !== "object") return undefined;
    const rec = o as Record<string, unknown>;
    if (typeof rec[key] === "string" || typeof rec[key] === "number") return String(rec[key]);
    for (const v of Object.values(rec)) {
      const r = find(v, key);
      if (r !== undefined) return r;
    }
    return undefined;
  };
  const n = find(body, "account_number");
  const s = find(body, "sequence");
  if (n === undefined || s === undefined) throw new Error("could not read account_number/sequence from the chain's account response");
  return { accountNumber: BigInt(n), sequence: BigInt(s) };
}

export async function fetchAccountSeq(rest: string, cosmos: string, f: Fetch = fetch): Promise<AccountSeq> {
  const res = await f(`${rest}/cosmos/auth/v1beta1/accounts/${cosmos}`);
  if (!res.ok) throw new Error(res.status === 404 ? `${cosmos} does not exist on chain yet: fund it from the faucet first` : `account lookup failed (${res.status})`);
  return parseAccountSeq(await res.json());
}

/** Broadcast over REST and wait for inclusion, so the caller sees the real DeliverTx code. */
export function restBroadcaster(rest: string, f: Fetch = fetch, pollMs = 1000, timeoutMs = 60_000): EthBroadcaster {
  return {
    async broadcastTx(tx: Uint8Array) {
      const res = await f(`${rest}/cosmos/tx/v1beta1/txs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tx_bytes: Buffer.from(tx).toString("base64"), mode: "BROADCAST_MODE_SYNC" }),
      });
      const j = (await res.json()) as { tx_response?: { code?: number; txhash?: string; raw_log?: string } };
      const r = j.tx_response;
      if (!r?.txhash) throw new Error(`broadcast failed (${res.status}): ${JSON.stringify(j).slice(0, 300)}`);
      if (r.code) return { code: r.code, transactionHash: r.txhash, rawLog: r.raw_log };
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await new Promise((ok) => setTimeout(ok, pollMs));
        const t = await f(`${rest}/cosmos/tx/v1beta1/txs/${r.txhash}`);
        if (t.ok) {
          const tj = (await t.json()) as { tx_response?: { code?: number; height?: string; raw_log?: string } };
          return { code: tj.tx_response?.code ?? 0, transactionHash: r.txhash, height: tj.tx_response?.height ? Number(tj.tx_response.height) : undefined, rawLog: tj.tx_response?.raw_log };
        }
      }
      throw new Error(`transaction ${r.txhash} was accepted but not seen in a block within ${timeoutMs / 1000}s`);
    },
  };
}

export interface NativePlan {
  /** Gas limits: generous, because an over-estimate only costs a little more fee. */
  registerGas: number;
  windowGas: number;
  /** Window: how many blocks, EVM txs, and the most uqor it may spend (value + fees). */
  window: { blocks: number; maxTxs: number; maxValueUqor: bigint };
}

export const DEFAULT_PLAN: NativePlan = {
  registerGas: 1_500_000,
  windowGas: 600_000,
  // ~5 hours on testnet, plenty of txs for deploy + seeding + a demo; maxValue covers fees (a 4M-gas tx at the min price is far below 2 QOR).
  window: { blocks: 17_280, maxTxs: 300, maxValueUqor: 5_000_000n },
};

async function signerFor(net: Net, mnemonic: string, mode: "classical" | "hybrid", signBytesVersion?: "v1" | "v2") {
  const account = await deriveUnifiedAccount(mnemonic, 0);
  const signer = new EthNativeSigner(account, { signMode: mode, rest: net.rest, ...(signBytesVersion ? { signBytesVersion } : {}) });
  return { account, signer };
}

const feeFor = async (net: Net, gas: number, f: Fetch) => {
  const price = await recommendedGasPriceUqor({ rest: net.rest!, fetch: f as never });
  return calculateFee(gas, `${price}uqor`);
};

export interface BuiltNativeTx {
  account: UnifiedAccount;
  params: EthTxParams;
  signer: EthNativeSigner;
}

/** Builds (does NOT broadcast) the registration tx for an account. Pure given its inputs: used by tests and `--dry-run`. */
export async function buildRegisterTx(net: Net, mnemonic: string, seq: AccountSeq, fee: ReturnType<typeof calculateFee>, signBytesVersion?: "v1" | "v2"): Promise<BuiltNativeTx> {
  const { account, signer } = await signerFor(net, mnemonic, "classical", signBytesVersion);
  const pubkey = Buffer.from(account.publicKey.replace(/^0x/, ""), "hex");
  const proofOfPossession = signProofOfPossession({ chainId: net.cosmosChainId!, account: account.cosmos, keypair: account.pqc });
  const msg = buildRegisterPqcKeyMsg(account.cosmos, { pqcKeypair: account.pqc, ecdsaPubkey: new Uint8Array(pubkey), proofOfPossession });
  return { account, signer, params: { chainId: net.cosmosChainId!, accountNumber: seq.accountNumber, sequence: seq.sequence, fee, messages: [msg], memo: "truebill: register ML-DSA-87 key" } };
}

export async function buildOpenWindowTx(net: Net, mnemonic: string, seq: AccountSeq, fee: ReturnType<typeof calculateFee>, plan: NativePlan = DEFAULT_PLAN, signBytesVersion?: "v1" | "v2"): Promise<BuiltNativeTx> {
  const { account, signer } = await signerFor(net, mnemonic, "hybrid", signBytesVersion);
  const msg = openEvmWindowMsg({ sender: account.cosmos, blocks: plan.window.blocks, maxTxs: plan.window.maxTxs, maxValue: plan.window.maxValueUqor.toString() });
  return { account, signer, params: { chainId: net.cosmosChainId!, accountNumber: seq.accountNumber, sequence: seq.sequence, fee, messages: [msg], memo: "truebill: open EVM window" } };
}

export interface PrepareResult {
  registered: "already" | "sent" | "skipped";
  window: "already" | "opened" | "skipped";
  txHashes: string[];
}

/** Brings one funded account to "can send EVM transactions". Idempotent. */
export async function prepareAccount(net: Net, mnemonic: string, opts: { dryRun?: boolean; plan?: NativePlan; fetchFn?: Fetch; log?: (s: string) => void } = {}): Promise<PrepareResult> {
  if (!net.rest || !net.cosmosChainId) return { registered: "skipped", window: "skipped", txHashes: [] };
  const f = opts.fetchFn ?? fetch;
  const log = opts.log ?? (() => {});
  const plan = opts.plan ?? DEFAULT_PLAN;
  const account = await deriveUnifiedAccount(mnemonic, 0);
  const result: PrepareResult = { registered: "skipped", window: "skipped", txHashes: [] };
  const broadcaster = restBroadcaster(net.rest, f);

  const status = await fetchPqcStatus({ rest: net.rest, address: account.cosmos, fetch: f as never });
  if (status.registered) {
    result.registered = "already";
  } else if (opts.dryRun) {
    log(`[dry run] would register the ML-DSA-87 key for ${account.cosmos}`);
  } else {
    const seq = await fetchAccountSeq(net.rest, account.cosmos, f);
    const built = await buildRegisterTx(net, mnemonic, seq, await feeFor(net, plan.registerGas, f));
    const r = await built.signer.signAndBroadcast(broadcaster, built.params);
    if (r.code !== 0) throw new Error(`key registration was refused (code ${r.code}): ${r.rawLog ?? "no detail"}`);
    result.registered = "sent";
    result.txHashes.push(r.transactionHash);
    log(`registered ML-DSA-87 key for ${account.cosmos} (${r.transactionHash})`);
  }

  const w = await fetchEvmWindow({ rest: net.rest, address: account.cosmos, fetch: f as never });
  if (w.live && w.remainingTxs > 20n) {
    result.window = "already";
  } else if (opts.dryRun) {
    log(`[dry run] would open an EVM window (${plan.window.blocks} blocks, ${plan.window.maxTxs} txs) for ${account.cosmos}`);
  } else {
    const seq = await fetchAccountSeq(net.rest, account.cosmos, f);
    const built = await buildOpenWindowTx(net, mnemonic, seq, await feeFor(net, plan.windowGas, f), plan);
    const r = await built.signer.signAndBroadcast(broadcaster, built.params);
    if (r.code !== 0) throw new Error(`opening the EVM window was refused (code ${r.code}): ${r.rawLog ?? "no detail"}`);
    result.window = "opened";
    result.txHashes.push(r.transactionHash);
    log(`opened EVM window for ${account.cosmos} (${r.transactionHash})`);
  }
  return result;
}


// ---------------------------------------------------------------------------------------------------------------
// Moving funds on the native lane (deployer -> demo accounts), and converting bank coins to ERC-20 balances.
// ---------------------------------------------------------------------------------------------------------------

const enc = new TextEncoder();
const varint = (n: number): number[] => { const o: number[] = []; let v = n; while (v > 127) { o.push((v & 127) | 128); v = Math.floor(v / 128); } o.push(v); return o; };
const field = (num: number, bytes: Uint8Array): number[] => [(num << 3) | 2, ...varint(bytes.length), ...bytes];
const str = (num: number, s: string) => field(num, enc.encode(s));

/** `cosmos.evm.erc20.v1.MsgConvertCoin { Coin coin = 1; string receiver = 2 (0x); string sender = 3 (bech32) }`, hand-encoded. */
export const MSG_CONVERT_COIN_TYPE_URL = "/cosmos.evm.erc20.v1.MsgConvertCoin";

export function encodeMsgConvertCoin(m: { denom: string; amount: string; receiver: string; sender: string }): Uint8Array {
  const coin = Uint8Array.from([...str(1, m.denom), ...str(2, m.amount)]);
  return Uint8Array.from([...field(1, coin), ...str(2, m.receiver), ...str(3, m.sender)]);
}

const convertCoinType = {
  fromPartial: (v: unknown) => v,
  encode: (v: { denom: string; amount: string; receiver: string; sender: string }) => ({ finish: () => encodeMsgConvertCoin(v) }),
  decode: () => { throw new Error("MsgConvertCoin decode is not needed here"); },
};

export const registryWithConvert = () => new Registry([...(qorechainRegistryTypes as never as [string, never][]), [MSG_CONVERT_COIN_TYPE_URL, convertCoinType as never]]);

export function convertCoinMsg(a: { cosmos: string; evm: string }, denom: string, amount: bigint) {
  return { typeUrl: MSG_CONVERT_COIN_TYPE_URL, value: { denom, amount: amount.toString(), receiver: a.evm, sender: a.cosmos } };
}

export interface MoveResult { txHash: string }

async function sendNative(net: Net, mnemonic: string, messages: EthTxParams["messages"], gas: number, memo: string, f: Fetch, registry?: Registry, signBytesVersion?: "v1" | "v2"): Promise<MoveResult> {
  const account = await deriveUnifiedAccount(mnemonic, 0);
  const signer = new EthNativeSigner(account, { signMode: "hybrid", rest: net.rest, registry, ...(signBytesVersion ? { signBytesVersion } : {}) });
  const seq = await fetchAccountSeq(net.rest!, account.cosmos, f);
  const r = await signer.signAndBroadcast(restBroadcaster(net.rest!, f), { chainId: net.cosmosChainId!, accountNumber: seq.accountNumber, sequence: seq.sequence, fee: await feeFor(net, gas, f), messages, memo });
  if (r.code !== 0) throw new Error(`${memo} was refused (code ${r.code}): ${r.rawLog ?? "no detail"}`);
  return { txHash: r.transactionHash };
}

/** Bank-sends a native coin (default QOR as `uqor`) from the funded account to others, hybrid-signed on the native lane. */
export async function sendCoin(net: Net, fromMnemonic: string, to: string[], amountEach: bigint, denom = "uqor", f: Fetch = fetch, log: (s: string) => void = () => {}): Promise<string[]> {
  const from = await deriveUnifiedAccount(fromMnemonic, 0);
  const hashes: string[] = [];
  for (const addr of to) {
    const msg = { typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: from.cosmos, toAddress: addr, amount: [{ denom, amount: amountEach.toString() }] } };
    const r = await sendNative(net, fromMnemonic, [msg], 300_000, `truebill: send ${denom.slice(0, 12)} to ${addr.slice(0, 10)}`, f);
    hashes.push(r.txHash);
    log(`sent ${amountEach} ${denom.slice(0, 14)} to ${addr} (${r.txHash})`);
  }
  return hashes;
}

export const sendQor = (net: Net, fromMnemonic: string, to: string[], uqorEach: bigint, f: Fetch = fetch, log: (s: string) => void = () => {}) => sendCoin(net, fromMnemonic, to, uqorEach, "uqor", f, log);

/** Converts a bank coin `erc20:0x…` into the ERC-20 token balance of the same account (needed before EVM contracts can use it). */
export async function convertCoinToErc20(net: Net, mnemonic: string, denom: string, amount: bigint, f: Fetch = fetch): Promise<MoveResult> {
  const a = await deriveUnifiedAccount(mnemonic, 0);
  return sendNative(net, mnemonic, [convertCoinMsg(a, denom, amount)], 500_000, "truebill: convert coin to ERC-20", f, registryWithConvert());
}
