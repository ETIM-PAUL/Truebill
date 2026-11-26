import { fetchRecipientKey } from "truebill-envelope/network";
import { hexToBytes, type Address, type PublicClient } from "viem";
import { businessRegistryAbi } from "../abi/businessRegistry";
import { BUSINESS_REGISTRY } from "./config";

export type KeySource = "business-registry" | "chain-kem-registry";

/**
 * The customer's ML-KEM-1024 public key. Tries TrueBill's BusinessRegistry first (customers that are
 * businesses), then QoreChain's native KEM registry. Throws a plain-English Error if neither has one:
 * we never invent a key or fall back to sending unencrypted.
 */
export async function resolveCustomerKey(
  client: Pick<PublicClient, "readContract">,
  customer: Address,
  rest = `${globalThis.location?.origin ?? ""}/lcd-testnet`,
): Promise<{ mlkemPublicKey: Uint8Array; source: KeySource }> {
  if (BUSINESS_REGISTRY) {
    try {
      const [biz, registered] = await client.readContract({ address: BUSINESS_REGISTRY, abi: businessRegistryAbi, functionName: "getBusiness", args: [customer] });
      if (registered && biz.mlkemPubKey.length > 2) return { mlkemPublicKey: hexToBytes(biz.mlkemPubKey), source: "business-registry" };
    } catch {
      /* fall through to the chain registry */
    }
  }
  try {
    const { mlkemPublicKey } = await fetchRecipientKey({ address: customer, rest });
    return { mlkemPublicKey, source: "chain-kem-registry" };
  } catch {
    throw new Error("This customer has not registered an encryption key yet, so the invoice cannot be sent privately. Ask them to register (as a business here, or a KEM key in QoreX) and try again.");
  }
}
