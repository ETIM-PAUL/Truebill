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
