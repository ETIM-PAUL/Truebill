import type { AnchorRecord, BusinessRecord, ChainReader } from "truebill-verify";
import { hexToBytes, type Address, type PublicClient } from "viem";
import { businessRegistryAbi } from "../abi/businessRegistry";
import { invoiceAnchorAbi } from "../abi/invoiceAnchor";
import { invoiceIdBytes32 } from "./invoiceFlow";

/** Adapts viem reads to the ChainReader that truebill-verify's six checks use. */
export function viemChainReader(client: Pick<PublicClient, "readContract">, registry: Address, anchor: Address): ChainReader {
  return {
    async getBusiness(address): Promise<BusinessRecord> {
      const [b, registered, , pending] = await client.readContract({ address: registry, abi: businessRegistryAbi, functionName: "getBusiness", args: [address as Address] });
      return { registered, name: b.name, mldsaPublicKey: registered ? hexToBytes(b.mldsaPubKey) : new Uint8Array(), payout: b.payout, hasPendingPayoutChange: pending };
    },
    async getAnchor(issuer, invoiceId): Promise<AnchorRecord | null> {
      const key = await client.readContract({ address: anchor, abi: invoiceAnchorAbi, functionName: "invoiceKey", args: [issuer as Address, invoiceIdBytes32(invoiceId)] });
      const inv = await client.readContract({ address: anchor, abi: invoiceAnchorAbi, functionName: "getInvoice", args: [key] });
      if (inv.anchoredAt === 0n) return null;
      return { issuer: inv.issuer, customer: inv.customer, invoiceHash: hexToBytes(inv.invoiceHash), amount: inv.amount, paid: inv.paidVia !== 0, disputed: inv.disputed };
    },
  };
}
