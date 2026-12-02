import { INVOICE_ANCHOR } from "./config";

/** The InvoiceAnchor the demo invoices below were recorded on (QoreChain testnet). They only exist there. */
const DEMO_ANCHOR = "0xa6557a36aa465131daba69f91a6023bfde98693b";

export interface DemoLink { label: string; blurb: string; key: `0x${string}` }

/** Real invoices recorded on testnet on 1 December 2026, one of each kind a customer meets. */
export const DEMO_LINKS: DemoLink[] = [
  { label: "A genuine, paid invoice", blurb: "Recorded by the verified Acme Supplies at 0x4DEb…2b8B and settled by the AI payer.", key: "0x9243a036abbdd7984d07f5c6db3402e4c53d5c4605e3c543fa46c93c64a4d3f7" },
  { label: "A look-alike sender", blurb: "Also says \"Acme Supplies\", but it is a different, unverified account. The page flags a possible impersonation.", key: "0x0e5b178e75ebd9220d4e24f18a00086ced798104efe6e22540214303938b6b99" },
  { label: "An invoice that does not exist", blurb: "A made-up invoice key. Nothing was ever recorded for it, so there is nothing to pay.", key: "0xabababababababababababababababababababababababababababababababab" },
];

/** Only offer the examples when the app points at the deployment that holds them. */
export const demoLinksAvailable = (): boolean => INVOICE_ANCHOR?.toLowerCase() === DEMO_ANCHOR;
