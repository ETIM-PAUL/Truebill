import { encodeFunctionData, type Abi, type Address } from "viem";
import { isValidMnemonic } from "truebill-envelope";
import { COSMOS_CHAIN_ID, restBase } from "./config";

/**
 * Post-quantum signing from the browser. The recovery phrase derives a QoreChain account whose transactions are
 * hybrid-signed (secp256k1 plus ML-DSA-87) on the native lane, instead of the classical EVM transaction a wallet sends.
 * The SDK is large, so it is only loaded when someone actually uses this mode.
 */

const net = () => ({ rest: restBase(), cosmosChainId: COSMOS_CHAIN_ID });

export const phraseLooksValid = (phrase: string | null | undefined): phrase is string => {
  if (!phrase) return false;
  const words = phrase.trim().split(/\s+/).filter(Boolean);
  return words.length === 24 && isValidMnemonic(phrase);
};

export interface PhraseAccount {
  /** The 0x address contracts see as msg.sender. */
  evm: Address;
  /** The qor1… address for the faucet and the native lane. */
  cosmos: string;
}

export async function phraseAccount(phrase: string): Promise<PhraseAccount> {
  const { deriveUnifiedAccount } = await import("truebill-native");
  const a = await deriveUnifiedAccount(phrase.trim().replace(/\s+/g, " "), 0);
  return { evm: a.evm as Address, cosmos: a.cosmos };
}

export interface PhraseStatus { qorUqor: bigint; keyRegistered: boolean }

export async function phraseStatus(acct: PhraseAccount): Promise<PhraseStatus> {
  const n = await import("truebill-native");
  const [qorUqor, status] = await Promise.all([
    n.qorBalanceUqor(net(), acct.cosmos),
    n.fetchPqcStatus({ rest: restBase(), address: acct.cosmos }).then((s) => s.registered).catch(() => false),
  ]);
  return { qorUqor, keyRegistered: status };
}

export const formatQor = (uqor: bigint) => (Number(uqor) / 1_000_000).toFixed(3).replace(/\.?0+$/, "") || "0";

export interface ContractCall { address: Address; abi: Abi; functionName: string; args: readonly unknown[] }

/** The limit is the chain's own estimate plus this margin (state can move between the estimate and inclusion). */
export const GAS_MARGIN = 1.15;
/** Enough for the one-time key registration and the estimate itself; checked before anything is sent. */
export const MIN_START_UQOR = 400_000n;

/**
 * Sends contract calls as ONE post-quantum-signed native transaction from the phrase's account. Makes sure the account
 * has QOR for fees and its ML-DSA key registered first. Returns the transaction hash (a Cosmos hash, not an EVM one).
 */
export async function pqSubmit(phrase: string, calls: readonly ContractCall[], onStatus: (s: string) => void = () => {}): Promise<string> {
  const n = await import("truebill-native");
  const mnemonic = phrase.trim().replace(/\s+/g, " ");
  const acct = await phraseAccount(phrase);
  const need = (uqor: bigint) => new Error(`This account needs about ${formatQor(uqor)} QOR for fees and has ${formatQor(balance)}. Send test QOR to ${acct.cosmos} (the same account as ${acct.evm}), then try again.`);
  onStatus("Checking your QOR balance…");
  let balance = await n.qorBalanceUqor(net(), acct.cosmos);
  if (balance < MIN_START_UQOR) throw need(MIN_START_UQOR);

  onStatus("Preparing your post-quantum key…");
  if (await n.ensurePqcKey(net(), mnemonic)) onStatus("Registered your post-quantum key.");

  const evmCalls = calls.map((c) => ({ to: c.address as string, data: encodeFunctionData({ abi: c.abi, functionName: c.functionName, args: c.args } as never) }));
  onStatus("Asking the chain how much gas this needs…");
  const estimate = await n.estimateEvmCallsGas(net(), mnemonic, evmCalls);
  const gas = Math.ceil(estimate * GAS_MARGIN);
  const price = Number(await n.recommendedGasPriceUqor({ rest: restBase() }));
  const fee = BigInt(Math.ceil(gas * price));
  balance = await n.qorBalanceUqor(net(), acct.cosmos);
  if (balance < fee) throw need(fee);

  onStatus("Signing with ML-DSA-87 and sending…");
  return n.sendEvmCallsHybrid(net(), mnemonic, evmCalls, { gas, memo: "truebill" });
}

/** Plain-English version of whatever went wrong on the native lane. */
export function explainPq(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/insufficient fee|insufficient funds|account .* not found|does not exist on chain/i.test(m)) return "This account has no QOR for fees. Send test QOR to it, then try again.";
  if (/execution reverted|revert/i.test(m)) return `The contract refused the call. ${m.replace(/^.*?(execution reverted:?)/i, "").trim().slice(0, 160)}`.trim();
  if (/out of gas/i.test(m)) return "The transaction ran out of gas. Try again, and tell us if it keeps happening.";
  return m.length > 300 ? `${m.slice(0, 300)}…` : m;
}

export const pqTxUrl = (hash: string) => `https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/${hash}`;
