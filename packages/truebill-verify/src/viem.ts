/**
 * The one chain adapter both callers use (web app in the browser, agent in Node): viem reads -> ChainReader.
 * Separate entry point so the core checks stay free of viem.
 */
import { hexToBytes, keccak256, stringToBytes, type Address, type PublicClient } from "viem";
import { businessRegistryReadAbi, invoiceAnchorReadAbi } from "./abi.js";
import type { AnchorRecord, BusinessRecord, ChainReader } from "./index.js";

/** On-chain id = keccak256 of the human invoice id (InvoiceAnchor scopes it per issuer). */
export const invoiceIdBytes32 = (invoiceId: string) => keccak256(stringToBytes(invoiceId));

export function viemChainReader(client: Pick<PublicClient, "readContract">, registry: Address, anchor: Address): ChainReader {
  return {
    async getBusiness(address): Promise<BusinessRecord> {
      const [b, registered, , pending] = await client.readContract({ address: registry, abi: businessRegistryReadAbi, functionName: "getBusiness", args: [address as Address] });
      return { registered, name: b.name, mldsaPublicKey: registered ? hexToBytes(b.mldsaPubKey) : new Uint8Array(), payout: b.payout, hasPendingPayoutChange: pending };
    },
    async getAnchor(issuer, invoiceId): Promise<AnchorRecord | null> {
      const key = await client.readContract({ address: anchor, abi: invoiceAnchorReadAbi, functionName: "invoiceKey", args: [issuer as Address, invoiceIdBytes32(invoiceId)] });
      const inv = await client.readContract({ address: anchor, abi: invoiceAnchorReadAbi, functionName: "getInvoice", args: [key] });
      if (inv.anchoredAt === 0n) return null;
      return { issuer: inv.issuer, customer: inv.customer, invoiceHash: hexToBytes(inv.invoiceHash), amount: inv.amount, paid: inv.paidVia !== 0, disputed: inv.disputed };
    },
  };
}
