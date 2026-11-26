/**
 * Resolve recipients from QoreChain's native KEM key registry
 * (`/qorechain/pqc/v1/kem/{address}`). Separate entry point so the core
 * library stays offline and runs anywhere.
 */
import { fetchMlkemPublicKey } from "@qorechain/qoreseal/network";
import { EnvelopeError } from "./errors.js";

export const TESTNET_REST = "https://api-testnet.qore.host";

/** The chain-registered ML-KEM-1024 public key for an address (`0x` or `qor1`). Throws `INVALID_KEY` if none. */
export async function fetchRecipientKey(args: { address: string; rest?: string }): Promise<{ mlkemPublicKey: Uint8Array }> {
  try {
    return { mlkemPublicKey: await fetchMlkemPublicKey({ rest: args.rest ?? TESTNET_REST, address: args.address }) };
  } catch (e) {
    throw new EnvelopeError("INVALID_KEY", `no ML-KEM-1024 key registered for ${args.address}`, { cause: e });
  }
}
