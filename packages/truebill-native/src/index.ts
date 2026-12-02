/**
 * The native-lane pieces shared by the deploy toolkit and the agent: reading an account's sequence, broadcasting a
 * hybrid-signed Cosmos transaction over REST, and opening an EVM authorisation window.
 *
 * QoreChain's EVM lane only accepts a transaction from an account with a live "window" (a limited number of blocks,
 * transactions and value). A window lasts about five hours, so anything that sends EVM transactions for longer must reopen it.
 */
import {
  EthNativeSigner, calculateFee, deriveUnifiedAccount, fetchEvmWindow, msg, openEvmWindowMsg, recommendedGasPriceUqor,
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

export { deriveUnifiedAccount };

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
  opts: { gasPerCall?: number; fetchFn?: Fetch; memo?: string } = {},
): Promise<string> {
  if (!net.rest || !net.cosmosChainId) throw new Error("This network has no REST endpoint, so a post-quantum transaction cannot be sent.");
  if (!calls.length) throw new Error("No calls to send.");
  const f = opts.fetchFn ?? fetch;
  const { account, signer } = await signerFor(net, mnemonic, "hybrid");
  const messages = calls.map((c) =>
    msg.crossvm.crossVmCall({ sender: account.cosmos, sourceVm: "cosmwasm", targetVm: "evm", targetContract: c.to, payload: hexBytes(c.data), funds: [], async: false, asyncGasLimit: "0", asyncMaxFactor: "0" } as never),
  );
  const seq = await fetchAccountSeq(net.rest, account.cosmos, f);
  // An approve measured 292,019 gas including the post-quantum verification; the limit is what is charged, so keep it tight.
  const fee = await feeFor(net, (opts.gasPerCall ?? 600_000) * calls.length, f);
  const r = await signer.signAndBroadcast(restBroadcaster(net.rest, f), { chainId: net.cosmosChainId, accountNumber: seq.accountNumber, sequence: seq.sequence, fee, messages, memo: opts.memo ?? "truebill" } as never);
  if (r.code !== 0) throw new Error(`The chain refused the transaction (code ${r.code}): ${r.rawLog ?? "no detail"}`);
  return r.transactionHash;
}
