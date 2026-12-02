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
import {
  DEFAULT_PLAN, buildOpenWindowTx, feeFor, fetchAccountSeq, parseAccountSeq, restBroadcaster, signerFor,
  type AccountSeq, type BuiltNativeTx, type NativePlan,
} from "truebill-native";

export { DEFAULT_PLAN, buildOpenWindowTx, fetchAccountSeq, parseAccountSeq, restBroadcaster };
export type { AccountSeq, BuiltNativeTx, NativePlan };

type Fetch = typeof fetch;

/** Builds (does NOT broadcast) the registration tx for an account. Pure given its inputs: used by tests and `--dry-run`. */
export async function buildRegisterTx(net: Net, mnemonic: string, seq: AccountSeq, fee: ReturnType<typeof calculateFee>, signBytesVersion?: "v1" | "v2"): Promise<BuiltNativeTx> {
  const { account, signer } = await signerFor(net, mnemonic, "classical", signBytesVersion);
  const pubkey = Buffer.from(account.publicKey.replace(/^0x/, ""), "hex");
  const proofOfPossession = signProofOfPossession({ chainId: net.cosmosChainId!, account: account.cosmos, keypair: account.pqc });
  const msg = buildRegisterPqcKeyMsg(account.cosmos, { pqcKeypair: account.pqc, ecdsaPubkey: new Uint8Array(pubkey), proofOfPossession });
  return { account, signer, params: { chainId: net.cosmosChainId!, accountNumber: seq.accountNumber, sequence: seq.sequence, fee, messages: [msg], memo: "truebill: register ML-DSA-87 key" } };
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
