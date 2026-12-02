import { INVOICE_ANCHOR } from "./config";

/** The InvoiceAnchor the demo invoices below were recorded on (QoreChain testnet). They only exist there. */
const DEMO_ANCHOR = "0xa6557a36aa465131daba69f91a6023bfde98693b";

export interface DemoLink { label: string; blurb: string; key: `0x${string}` }

/** Real invoices recorded on testnet on 1 December 2026, one of each kind a customer meets. */
export const DEMO_LINKS: DemoLink[] = [
  { label: "A genuine, paid invoice", blurb: "Recorded by Acme Supplies at 0x4DEb…2b8B and settled by the AI payer.", key: "0xaec532e58e1fc34f2f85a2b657a9d829bfcbee64e573f8f72a45d7d372f949b9" },
  { label: "A look-alike sender", blurb: "Also says \"Acme Supplies\", but the sender address is a different account. Compare the addresses.", key: "0x08227dc043b0e1093400209d16a02018f92aef52c4413cd443595db070f9e420" },
  { label: "An invoice that does not exist", blurb: "A made-up invoice key. Nothing was ever recorded for it, so there is nothing to pay.", key: "0xabababababababababababababababababababababababababababababababab" },
];

/** Only offer the examples when the app points at the deployment that holds them. */
export const demoLinksAvailable = (): boolean => INVOICE_ANCHOR?.toLowerCase() === DEMO_ANCHOR;
