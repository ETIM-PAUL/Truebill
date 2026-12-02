/**
 * The native-lane pieces shared by the deploy toolkit and the agent: reading an account's sequence, broadcasting a
 * hybrid-signed Cosmos transaction over REST, and opening an EVM authorisation window.
 *
 * QoreChain's EVM lane only accepts a transaction from an account with a live "window" (a limited number of blocks,
 * transactions and value). A window lasts about five hours, so anything that sends EVM transactions for longer must reopen it.
 */
import {
  EthNativeSigner, bech32ToHex, buildRegisterPqcKeyMsg, calculateFee, deriveUnifiedAccount, fetchEvmWindow, fetchPqcStatus, msg, openEvmWindowMsg,
  recommendedGasPriceUqor, resolveSignBytesVersion, signProofOfPossession,
  type EthBroadcaster, type EthTxParams, type UnifiedAccount,
} from "@qorechain/sdk";

/** The part of a network description the native lane needs. */
export interface NativeNet {
  rest?: string;
  cosmosChainId?: string;
}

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

/** Base64 without Node's Buffer, so this package also runs in a browser. */
export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Broadcast over REST and wait for inclusion, so the caller sees the real DeliverTx code. */
export function restBroadcaster(rest: string, f: Fetch = fetch, pollMs = 1000, timeoutMs = 60_000): EthBroadcaster {
  return {
    async broadcastTx(tx: Uint8Array) {
      const res = await f(`${rest}/cosmos/tx/v1beta1/txs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tx_bytes: toBase64(tx), mode: "BROADCAST_MODE_SYNC" }),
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

export async function signerFor(net: NativeNet, mnemonic: string, mode: "classical" | "hybrid", signBytesVersion?: "v1" | "v2") {
  const account = await deriveUnifiedAccount(mnemonic, 0);
  const signer = new EthNativeSigner(account, { signMode: mode, rest: net.rest, ...(signBytesVersion ? { signBytesVersion } : {}) });
  return { account, signer };
}

export const feeFor = async (net: NativeNet, gas: number, f: Fetch) => {
  const price = await recommendedGasPriceUqor({ rest: net.rest!, fetch: f as never });
  return calculateFee(gas, `${price}uqor`);
};


export interface BuiltNativeTx {
  account: UnifiedAccount;
  params: EthTxParams;
  signer: EthNativeSigner;
}

export async function buildOpenWindowTx(net: NativeNet, mnemonic: string, seq: AccountSeq, fee: ReturnType<typeof calculateFee>, plan: NativePlan = DEFAULT_PLAN, signBytesVersion?: "v1" | "v2"): Promise<BuiltNativeTx> {
  const { account, signer } = await signerFor(net, mnemonic, "hybrid", signBytesVersion);
  const msg = openEvmWindowMsg({ sender: account.cosmos, blocks: plan.window.blocks, maxTxs: plan.window.maxTxs, maxValue: plan.window.maxValueUqor.toString() });
  return { account, signer, params: { chainId: net.cosmosChainId!, accountNumber: seq.accountNumber, sequence: seq.sequence, fee, messages: [msg], memo: "truebill: open EVM window" } };
}

/** Opens a fresh window for the account behind `mnemonic`. Returns the transaction hash; throws a plain Error if the chain refuses it. */
export async function openWindow(net: NativeNet, mnemonic: string, opts: { plan?: NativePlan; fetchFn?: Fetch } = {}): Promise<string> {
  if (!net.rest || !net.cosmosChainId) throw new Error("This network has no REST endpoint, so a window cannot be opened.");
  const f = opts.fetchFn ?? fetch;
  const plan = opts.plan ?? DEFAULT_PLAN;
  const account = await deriveUnifiedAccount(mnemonic, 0);
  const seq = await fetchAccountSeq(net.rest, account.cosmos, f);
  const built = await buildOpenWindowTx(net, mnemonic, seq, await feeFor(net, plan.windowGas, f), plan);
  const r = await built.signer.signAndBroadcast(restBroadcaster(net.rest, f), built.params);
  if (r.code !== 0) throw new Error(`opening the EVM window was refused (code ${r.code}): ${r.rawLog ?? "no detail"}`);
  return r.transactionHash;
}

export interface WindowState {
  live: boolean;
  remainingTxs: bigint;
  remainingBlocks: bigint;
}

/** The account's current window, read from the chain. */
export async function readWindow(net: NativeNet, cosmos: string, f: Fetch = fetch): Promise<WindowState> {
  if (!net.rest) throw new Error("This network has no REST endpoint.");
  const w = await fetchEvmWindow({ rest: net.rest, address: cosmos, fetch: f as never });
  return { live: w.live, remainingTxs: w.remainingTxs, remainingBlocks: w.remainingBlocks };
}

export { deriveUnifiedAccount, recommendedGasPriceUqor };

/** A call into an EVM contract: its address and ABI-encoded calldata. */
export interface EvmCall {
  to: string;
  data: string;
}

const hexBytes = (h: string): Uint8Array => {
  const x = h.replace(/^0x/, "");
  if (x.length % 2 || /[^0-9a-fA-F]/.test(x)) throw new Error("calldata is not valid hex");
  return Uint8Array.from(x.match(/../g) ?? [], (b) => parseInt(b, 16));
};

/** Builds the `MsgCrossVMCall` messages for a batch of EVM calls from `sender`. */
function crossVmMessages(sender: string, calls: readonly EvmCall[]) {
  return calls.map((c) =>
    msg.crossvm.crossVmCall({ sender, sourceVm: "cosmwasm", targetVm: "evm", targetContract: c.to.toLowerCase(), payload: hexBytes(c.data), funds: [], async: false, asyncGasLimit: "0", asyncMaxFactor: "0" } as never),
  );
}

/**
 * Asks the chain how much gas these calls need, by simulating the signed hybrid transaction (nothing is broadcast and no fee is
 * charged). Use the result, plus a margin, as the gas limit: the fee is the limit times the gas price, so a guess is either
 * wasteful or runs out of gas and loses the fee.
 */
export async function estimateEvmCallsGas(net: NativeNet, mnemonic: string, calls: readonly EvmCall[], opts: { fetchFn?: Fetch } = {}): Promise<number> {
  if (!net.rest || !net.cosmosChainId) throw new Error("This network has no REST endpoint.");
  const f = opts.fetchFn ?? fetch;
  const { account, signer } = await signerFor(net, mnemonic, "hybrid");
  const seq = await fetchAccountSeq(net.rest, account.cosmos, f);
  const signBytesVersion = await resolveSignBytesVersion({ chainId: net.cosmosChainId, rest: net.rest } as never);
  const raw = signer.sign({
    signBytesVersion, chainId: net.cosmosChainId, accountNumber: seq.accountNumber, sequence: seq.sequence,
    fee: { amount: [{ denom: "uqor", amount: "1" }], gas: "50000000" }, messages: crossVmMessages(account.cosmos, calls), memo: "truebill: gas estimate",
  } as never);
  const bytes = (raw as { txRawBytes: Uint8Array }).txRawBytes;
  const res = await f(`${net.rest}/cosmos/tx/v1beta1/simulate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tx_bytes: toBase64(bytes) }) });
  const j = (await res.json().catch(() => ({}))) as { gas_info?: { gas_used?: string }; message?: string };
  const used = Number(j.gas_info?.gas_used ?? NaN);
  if (!res.ok || !Number.isFinite(used)) throw new Error(`The chain could not estimate the gas: ${j.message ?? `HTTP ${res.status}`}`);
  return used;
}

/**
 * Sends contract calls as ONE native-lane transaction carrying a post-quantum signature.
 *
 * Each call becomes a `MsgCrossVMCall` into the EVM, so the whole transaction is hybrid-signed (secp256k1 plus
 * ML-DSA-87), unlike an EVM-lane transaction, which is classical by design. Verified on QoreChain testnet: the contract
 * sees the sender's own EVM address as `msg.sender`, and no EVM authorisation window is needed. Several calls in one
 * transaction run in order and succeed or fail together.
 *
 * Returns the transaction hash. Throws a plain Error with the chain's reason if it is refused or reverts.
 */
export async function sendEvmCallsHybrid(
  net: NativeNet,
  mnemonic: string,
  calls: readonly EvmCall[],
  opts: { gasPerCall?: number; /** Total gas limit; overrides gasPerCall. The fee is the limit times the gas price, so keep it tight. */ gas?: number; fetchFn?: Fetch; memo?: string } = {},
): Promise<string> {
  if (!net.rest || !net.cosmosChainId) throw new Error("This network has no REST endpoint, so a post-quantum transaction cannot be sent.");
  if (!calls.length) throw new Error("No calls to send.");
  const f = opts.fetchFn ?? fetch;
  const { account, signer } = await signerFor(net, mnemonic, "hybrid");
  const messages = crossVmMessages(account.cosmos, calls);
  const seq = await fetchAccountSeq(net.rest, account.cosmos, f);
  // An approve measured 292,019 gas including the post-quantum verification; the limit is what is charged, so keep it tight.
  const fee = await feeFor(net, opts.gas ?? (opts.gasPerCall ?? 600_000) * calls.length, f);
  const r = await signer.signAndBroadcast(restBroadcaster(net.rest, f), { chainId: net.cosmosChainId, accountNumber: seq.accountNumber, sequence: seq.sequence, fee, messages, memo: opts.memo ?? "truebill" } as never);
  if (r.code !== 0) throw new Error(`The chain refused the transaction (code ${r.code}): ${r.rawLog ?? "no detail"}`);
  return r.transactionHash;
}

/** Builds (does NOT broadcast) the transaction that registers an account's ML-DSA-87 key. Classically signed: the one message allowed before a key exists. */
export async function buildRegisterTx(net: NativeNet, mnemonic: string, seq: AccountSeq, fee: ReturnType<typeof calculateFee>, signBytesVersion?: "v1" | "v2"): Promise<BuiltNativeTx> {
  const { account, signer } = await signerFor(net, mnemonic, "classical", signBytesVersion);
  const pubkey = hexBytes(account.publicKey);
  const proofOfPossession = signProofOfPossession({ chainId: net.cosmosChainId!, account: account.cosmos, keypair: account.pqc });
  const m = buildRegisterPqcKeyMsg(account.cosmos, { pqcKeypair: account.pqc, ecdsaPubkey: pubkey, proofOfPossession });
  return { account, signer, params: { chainId: net.cosmosChainId!, accountNumber: seq.accountNumber, sequence: seq.sequence, fee, messages: [m], memo: "truebill: register ML-DSA-87 key" } };
}

/**
 * Makes sure the account behind `mnemonic` has its ML-DSA-87 key registered (required before any hybrid transaction).
 * Returns the registration transaction hash, or null if it was already registered. Needs QOR for the fee.
 */
export async function ensurePqcKey(net: NativeNet, mnemonic: string, opts: { gas?: number; fetchFn?: Fetch } = {}): Promise<string | null> {
  if (!net.rest || !net.cosmosChainId) throw new Error("This network has no REST endpoint.");
  const f = opts.fetchFn ?? fetch;
  const account = await deriveUnifiedAccount(mnemonic, 0);
  if ((await fetchPqcStatus({ rest: net.rest, address: account.cosmos, fetch: f as never })).registered) return null;
  const seq = await fetchAccountSeq(net.rest, account.cosmos, f);
  const built = await buildRegisterTx(net, mnemonic, seq, await feeFor(net, opts.gas ?? 600_000, f));
  const r = await built.signer.signAndBroadcast(restBroadcaster(net.rest, f), built.params);
  if (r.code !== 0) throw new Error(`Registering the post-quantum key was refused (code ${r.code}): ${r.rawLog ?? "no detail"}`);
  return r.transactionHash;
}

/** The account's QOR balance in uqor (1 QOR = 1,000,000 uqor). Zero for an account that does not exist on chain yet. */
export async function qorBalanceUqor(net: NativeNet, cosmos: string, f: Fetch = fetch): Promise<bigint> {
  if (!net.rest) throw new Error("This network has no REST endpoint.");
  const res = await f(`${net.rest}/cosmos/bank/v1beta1/balances/${cosmos}/by_denom?denom=uqor`);
  if (!res.ok) throw new Error(`balance lookup failed (${res.status})`);
  const j = (await res.json()) as { balance?: { amount?: string } };
  return BigInt(j.balance?.amount ?? "0");
}

export { fetchPqcStatus };

// ---------------------------------------------------------------------------------------------------------------
// Finding cross-VM calls. An EVM contract call made through MsgCrossVMCall emits its events inside the EVM, but QoreChain's
// eth_getLogs does not return them. What the chain does record is a `crossvm_request` event naming the target contract, so
// calls are found by searching transactions and reading the calldata from the message.
// ---------------------------------------------------------------------------------------------------------------

/** One successful cross-VM call into an EVM contract. */
export interface CrossVmCallRecord {
  height: number;
  txHash: string;
  /** The caller as a lowercase 0x address: what the contract saw as msg.sender. */
  sender: string;
  /** ABI-encoded calldata, 0x-prefixed. */
  data: string;
}

const b64ToHex = (b64: string): string => {
  const bin = atob(b64);
  let out = "0x";
  for (let i = 0; i < bin.length; i++) out += bin.charCodeAt(i).toString(16).padStart(2, "0");
  return out;
};

interface TxSearchBody {
  txs?: { body?: { messages?: { "@type"?: string; sender?: string; target_vm?: string; target_contract?: string; payload?: string }[] } }[];
  tx_responses?: { code?: number; height?: string; txhash?: string }[];
  total?: string;
  message?: string;
}

/** Pulls the successful `MsgCrossVMCall`s into `contract` out of one page of a Cosmos transaction search. Pure. */
export function parseCrossVmCalls(page: unknown, contract: string): CrossVmCallRecord[] {
  const body = (page ?? {}) as TxSearchBody;
  const want = contract.toLowerCase();
  const out: CrossVmCallRecord[] = [];
  (body.txs ?? []).forEach((tx, i) => {
    const r = body.tx_responses?.[i];
    if (!r || r.code !== 0) return; // a failed transaction changed nothing
    for (const m of tx.body?.messages ?? []) {
      if (!m["@type"]?.endsWith(".MsgCrossVMCall") || m.target_vm !== "evm" || m.target_contract?.toLowerCase() !== want || !m.sender || !m.payload) continue;
      out.push({ height: Number(r.height), txHash: String(r.txhash), sender: bech32ToHex(m.sender).toLowerCase().replace(/^(?!0x)/, "0x"), data: b64ToHex(m.payload) });
    }
  });
  return out;
}

const PAGE = 100;

/**
 * Every successful cross-VM call into `contract` from `fromHeight` to the chain's current height, oldest first.
 * `scannedTo` is the height it is complete to, so the next scan can start at `scannedTo + 1`.
 */
export async function listCrossVmCalls(
  net: NativeNet, contract: string, opts: { fromHeight?: number; fetchFn?: Fetch; maxPages?: number } = {},
): Promise<{ calls: CrossVmCallRecord[]; scannedTo: number }> {
  if (!net.rest) throw new Error("This network has no REST endpoint.");
  const f = opts.fetchFn ?? fetch;
  // Read the head first so nothing included while we search is skipped by the next scan.
  const latest = await f(`${net.rest}/cosmos/base/tendermint/v1beta1/blocks/latest`);
  if (!latest.ok) throw new Error(`could not read the latest block (${latest.status})`);
  const head = Number(((await latest.json()) as { block?: { header?: { height?: string } } }).block?.header?.height);
  if (!Number.isFinite(head)) throw new Error("could not read the latest block height");
  const from = opts.fromHeight ?? 0;
  if (from > head) return { calls: [], scannedTo: head };
  const query = `crossvm_request.target_contract='${contract.toLowerCase()}' AND tx.height>=${from} AND tx.height<=${head}`;
  const calls: CrossVmCallRecord[] = [];
  for (let page = 1; page <= (opts.maxPages ?? 200); page++) {
    const url = `${net.rest}/cosmos/tx/v1beta1/txs?query=${encodeURIComponent(query)}&order_by=ORDER_BY_ASC&limit=${PAGE}&page=${page}`;
    const res = await f(url);
    const j = (await res.json().catch(() => ({}))) as TxSearchBody;
    if (!res.ok) throw new Error(`transaction search failed (${res.status}${j.message ? `: ${j.message}` : ""})`);
    calls.push(...parseCrossVmCalls(j, contract));
    const got = j.txs?.length ?? 0;
    if (got < PAGE || page * PAGE >= Number(j.total ?? 0)) return { calls, scannedTo: head };
  }
  throw new Error("too many cross-VM calls to scan in one go; try again from a later height");
}
