import { fetchEvmWindow, fetchPqcStatus } from "@qorechain/sdk";
import { formatUnits, type Address, type PublicClient } from "viem";
import type { Net } from "./network.js";

const erc20Abi = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "o", type: "address" }], outputs: [{ type: "uint256" }] }] as const;

export interface AccountStatus {
  /** QOR in wei (1 QOR = 1e18). */
  qor: bigint;
  /** fUSD in micro-units. */
  fusd: bigint;
  pqcRegistered?: boolean;
  possessionProven?: boolean;
  window?: { live: boolean; remainingTxs: bigint; remainingValue: bigint; remainingBlocks: bigint };
  notes: string[];
}

export async function accountStatus(net: Net, pub: PublicClient, token: Address | undefined, a: { evm: string; cosmos: string }): Promise<AccountStatus> {
  const notes: string[] = [];
  const qor = await pub.getBalance({ address: a.evm as Address });
  const fusd = token ? ((await pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [a.evm as Address] })) as bigint) : 0n;
  const s: AccountStatus = { qor, fusd, notes };
  if (net.rest) {
    try {
      const p = await fetchPqcStatus({ rest: net.rest, address: a.cosmos });
      s.pqcRegistered = p.registered;
      s.possessionProven = p.possessionProven;
    } catch (e) {
      notes.push(`could not read PQC key status: ${e instanceof Error ? e.message : e}`);
    }
    try {
      const w = await fetchEvmWindow({ rest: net.rest, address: a.cosmos });
      s.window = { live: w.live, remainingTxs: w.remainingTxs, remainingValue: w.remainingValue, remainingBlocks: w.remainingBlocks };
    } catch (e) {
      notes.push(`could not read EVM window: ${e instanceof Error ? e.message : e}`);
    }
  }
  return s;
}

export const fmtQor = (wei: bigint) => formatUnits(wei, 18);
export const fmtUsd = (u: bigint) => formatUnits(u, 6);

/** What an account still needs before it can send EVM transactions on this network. */
export function whatsMissing(net: Net, s: AccountStatus, minQorWei = 10n ** 17n): string[] {
  const m: string[] = [];
  if (s.qor < minQorWei) m.push(`needs QOR (has ${fmtQor(s.qor)}; claim from the faucet)`);
  if (net.hasPrecompile) {
    if (s.pqcRegistered === false) m.push("needs its ML-DSA key registered on the native lane");
    if (s.window && !s.window.live) m.push("needs an open EVM window");
  }
  return m;
}
