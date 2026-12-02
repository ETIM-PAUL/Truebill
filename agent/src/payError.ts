/**
 * Turns a failed payment into one sentence a person can act on. The raw error from the RPC client is
 * a multi-line dump (request arguments, calldata, docs links) that is useless on a dashboard.
 */
export function describePayError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const short = (e as { shortMessage?: unknown } | null)?.shortMessage;
  const msg = typeof short === "string" && short ? `${short} ${raw}` : raw;

  if (/evm authori[sz]ation window/i.test(msg) || /authori[sz]ation window (exhausted|expired|not (open|found))/i.test(msg)) {
    return "The agent's account has no usable EVM authorisation window, so QoreChain refused the transaction. Open a new window for the agent's address; the agent retries on its own.";
  }
  if (/no (registered )?(pqc|ml-?dsa) key|pqc key (not found|missing)/i.test(msg)) {
    return "The agent's account has no registered ML-DSA key on QoreChain, so it cannot send transactions yet.";
  }
  if (/insufficient funds|exceeds balance|transfer amount exceeds|insufficient balance/i.test(msg)) {
    return "The agent's account does not have enough fUSD (or QOR for fees) to pay this invoice.";
  }
  if (/user rejected|denied/i.test(msg)) return "The payment was declined. Nothing was paid.";
  const first = (typeof short === "string" && short ? short : raw).split("\n")[0]!.trim();
  return first.length > 200 ? `${first.slice(0, 197)}…` : first;
}
