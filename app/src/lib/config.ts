import type { Address } from "viem";

/** QoreChain testnet (EVM chain id 9800). */
export const CHAIN_ID = 9800;
export const EXPLORER = "https://explore.qore.network";

const ADDR = /^0x[0-9a-fA-F]{40}$/;

/**
 * Deployed BusinessRegistry. Set VITE_BUSINESS_REGISTRY after running contracts/script/Deploy.s.sol.
 * `undefined` makes the UI say so plainly instead of sending transactions to nowhere.
 */
export const BUSINESS_REGISTRY: Address | undefined = (() => {
  const v = import.meta.env.VITE_BUSINESS_REGISTRY as string | undefined;
  return v && ADDR.test(v) ? (v as Address) : undefined;
})();
