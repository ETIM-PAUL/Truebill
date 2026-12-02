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

const addr = (v: string | undefined): Address | undefined => (v && ADDR.test(v) ? (v as Address) : undefined);

/** Deployed InvoiceAnchor (VITE_INVOICE_ANCHOR). */
export const INVOICE_ANCHOR: Address | undefined = addr(import.meta.env.VITE_INVOICE_ANCHOR as string | undefined);

/** Envelope store base URL (truebill-store). Override with VITE_STORE_URL. */
export const STORE_URL: string = ((import.meta.env.VITE_STORE_URL as string | undefined) ?? "http://localhost:8787").replace(/\/+$/, "");

/** Test stablecoin the invoices are denominated and paid in. */
export const CURRENCY = "fUSD";

/** fUSD, the test stablecoin invoices are paid in. Override with VITE_PAY_TOKEN. */
export const PAY_TOKEN: Address = addr(import.meta.env.VITE_PAY_TOKEN as string | undefined) ?? "0x97143B771D34ddb9130b807b135Ae675A5a963CA";

/** First block to scan for InvoiceAnchored events (set to the anchor's deploy block to keep scans small). */
export const ANCHOR_FROM_BLOCK: bigint = (() => {
  try { return BigInt((import.meta.env.VITE_ANCHOR_FROM_BLOCK as string | undefined) || "0"); } catch { return 0n; }
})();

/** The agent's local dashboard API (agent/src/api.ts). Override with VITE_AGENT_URL. */
export const AGENT_URL: string = ((import.meta.env.VITE_AGENT_URL as string | undefined) ?? "http://127.0.0.1:8788").replace(/\/+$/, "");

/** Stores the Inbox will download envelopes from: the configured store plus VITE_STORE_ORIGINS (comma separated). Anything else is refused. */
export const TRUSTED_STORE_ORIGINS: string[] = (() => {
  const out = new Set<string>();
  const add = (u: string) => { try { out.add(new URL(u).origin); } catch { /* ignore malformed entries */ } };
  add(STORE_URL);
  for (const o of ((import.meta.env.VITE_STORE_ORIGINS as string | undefined) ?? "").split(",")) if (o.trim()) add(o.trim());
  return [...out];
})();

/** QoreChain's Cosmos chain id, needed to build native-lane (post-quantum) transactions. */
export const COSMOS_CHAIN_ID = (import.meta.env.VITE_COSMOS_CHAIN_ID as string | undefined) || "qorechain-diana";

/** REST for native-lane reads and broadcasts, through this site's proxy (the public REST nodes send no CORS headers). */
export const restBase = () => `${globalThis.location?.origin ?? ""}/lcd-testnet`;
