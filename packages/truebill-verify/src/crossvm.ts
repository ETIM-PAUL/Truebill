/**
 * Invoices and registrations made through a post-quantum-signed native transaction (a cross-VM call) do not appear in
 * eth_getLogs, so they cannot be found by watching events. This module turns the calls themselves, found by searching
 * transactions (see truebill-native `listCrossVmCalls`), back into the same facts the events would have given.
 */
import { decodeFunctionData, encodeAbiParameters, keccak256, parseAbi, type Address, type Hex } from "viem";

/** Structurally the same as truebill-native's CrossVmCallRecord, so this package does not depend on it. */
export interface CrossVmCall {
  height: number;
  txHash: string;
  /** What the contract saw as msg.sender. */
  sender: string;
  /** ABI-encoded calldata, 0x-prefixed. */
  data: string;
}

/** Finds the successful cross-VM calls into `contract` from `fromHeight`. Complete up to `scannedTo`. */
export type CrossVmSource = (contract: string, fromHeight: number) => Promise<{ calls: CrossVmCall[]; scannedTo: number }>;

const anchorAbi = parseAbi(["function anchor(bytes32 invoiceId, address customer, bytes32 invoiceHash, uint128 amount, string ciphertextURI, bytes sig)"]);
const registryAbi = parseAbi(["function register(string name, bytes mldsaPubKey, bytes mlkemPubKey, address payout, bytes sig)"]);

export interface AnchoredFromCall {
  /** The invoice key the contract derived (keccak256 of issuer and invoice id). */
  key: Hex;
  issuer: Address;
  customer: Address;
  ciphertextURI: string;
  amount: bigint;
  height: number;
  txHash: string;
}

/** On-chain id of an invoice: what InvoiceAnchor.invoiceKey computes. */
export const invoiceKeyOf = (issuer: string, invoiceId: Hex): Hex => keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [issuer as Address, invoiceId]));

/** The `anchor(...)` calls among `calls`. Anything else, or calldata that does not decode, is ignored. */
export function anchorsFromCalls(calls: readonly CrossVmCall[]): AnchoredFromCall[] {
  const out: AnchoredFromCall[] = [];
  for (const c of calls) {
    try {
      const { functionName, args } = decodeFunctionData({ abi: anchorAbi, data: c.data as Hex });
      if (functionName !== "anchor") continue;
      const [invoiceId, customer, , amount, ciphertextURI] = args;
      out.push({ key: invoiceKeyOf(c.sender.toLowerCase(), invoiceId), issuer: c.sender.toLowerCase() as Address, customer: customer.toLowerCase() as Address, ciphertextURI, amount, height: c.height, txHash: c.txHash });
    } catch { /* not an anchor call */ }
  }
  return out;
}

export interface RegisteredFromCall {
  account: Address;
  name: string;
  height: number;
}

/** The `register(...)` calls among `calls`. */
export function registrationsFromCalls(calls: readonly CrossVmCall[]): RegisteredFromCall[] {
  const out: RegisteredFromCall[] = [];
  for (const c of calls) {
    try {
      const { functionName, args } = decodeFunctionData({ abi: registryAbi, data: c.data as Hex });
      if (functionName !== "register") continue;
      out.push({ account: c.sender.toLowerCase() as Address, name: args[0], height: c.height });
    } catch { /* not a register call */ }
  }
  return out;
}
