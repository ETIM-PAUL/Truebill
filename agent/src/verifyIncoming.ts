import { EnvelopeError, openInvoice, type Invoice, type SealKeyPair } from "truebill-envelope";
import { verifyInvoice, type ChainReader, type VerifyResult } from "truebill-verify";

export type Incoming =
  | { ok: true; invoice: Invoice; result: VerifyResult }
  | { ok: false; reason: "NOT_FOR_US" | "UNREADABLE"; message: string };

/**
 * The agent's front door for an incoming invoice: decrypt with the agent's own ML-KEM key, then run the
 * SAME six checks the web app runs. Only `result.verified` may lead to payment; the LLM (Phase 14) can
 * explain the outcome but never overrides it.
 */
export async function verifyIncoming(args: {
  envelope: Uint8Array;
  keys: SealKeyPair;
  /** The address the agent pays from (check 5: invoice must be addressed to it). */
  agentAddress: string;
  chain: ChainReader;
  maxTotal?: bigint;
}): Promise<Incoming> {
  let opened;
  try {
    opened = openInvoice({ envelope: args.envelope, keys: args.keys });
  } catch (e) {
    if (e instanceof EnvelopeError && e.code === "NOT_A_RECIPIENT") return { ok: false, reason: "NOT_FOR_US", message: "This envelope was not sealed to the agent's key." };
    return { ok: false, reason: "UNREADABLE", message: e instanceof Error ? e.message : "Could not open the envelope." };
  }
  const result = await verifyInvoice({ invoice: opened.invoice, signature: opened.signature, openerAddress: args.agentAddress, chain: args.chain, maxTotal: args.maxTotal });
  return { ok: true, invoice: opened.invoice, result };
}
