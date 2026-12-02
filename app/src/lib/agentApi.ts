export interface Decision {
  ts: string;
  key: string;
  invoiceId?: string;
  issuer?: string;
  issuerName?: string;
  total?: string;
  currency?: string;
  action: "PAY" | "HOLD" | "REJECT" | "SKIP";
  reasons: string[];
  checks?: { id: number; title: string; passed: boolean; message: string; skipped?: boolean }[];
  txHash?: string;
  /** "pq": a native-lane transaction carrying a post-quantum (ML-DSA-87) signature. "evm": a classical EVM transaction. */
  lane?: "pq" | "evm";
  dryRun?: boolean;
  explanation?: { text: string; source: "llm" | "template" };
}

export interface Policy {
  requireAllowlist: boolean;
  allowlist: string[];
  maxPerInvoice?: string;
  dailyCap?: string;
}

/** What the agent reports about its EVM window (QoreChain only accepts EVM transactions from an account with a live one). */
export interface WindowInfo {
  auto: boolean;
  live?: boolean;
  remainingTxs?: number;
  remainingBlocks?: number;
  lastRenewedAt?: string;
  problem?: string;
}

/** About one block per second on testnet (a 17,280-block window is roughly five hours). */
const SECONDS_PER_BLOCK = 1.04;

export function describeWindow(w: WindowInfo | undefined): { tone: "ok" | "warn" | "bad" | "off"; text: string; problem?: string } {
  if (!w) return { tone: "off", text: "Not reported by this agent version." };
  if (w.live === undefined) return w.problem ? { tone: "bad", text: "Unknown", problem: w.problem } : { tone: "off", text: w.auto ? "Not checked yet." : "Not managed by the agent." };
  const mins = Math.floor(((w.remainingBlocks ?? 0) * SECONDS_PER_BLOCK) / 60);
  const left = mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`;
  const renews = w.auto ? " The agent renews it by itself." : " Not renewed automatically.";
  if (!w.live) return { tone: "bad", text: `Closed: the agent cannot pay.${renews}`, problem: w.problem };
  const low = (w.remainingBlocks ?? 0) < 3_600 || (w.remainingTxs ?? 0) < 40;
  return { tone: w.problem ? "bad" : low ? "warn" : "ok", text: `Open, about ${left} and ${w.remainingTxs ?? 0} transactions left.${renews}`, problem: w.problem };
}

export interface AgentStatus {
  address: string;
  dryRun: boolean;
  explainer: "openai" | "claude" | "template";
  lastBlock: string;
  paid: number;
  held: number;
  rejected: number;
  skipped: number;
  lane?: "pq" | "evm";
  window?: WindowInfo;
}

export class AgentApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export function agentClient(base: string, token: string, fetchFn: typeof fetch = fetch) {
  const call = async <T>(path: string, init?: RequestInit): Promise<T> => {
    let res: Response;
    try {
      res = await fetchFn(base + path, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init?.headers ?? {}) } });
    } catch {
      throw new AgentApiError("Cannot reach the agent. Is it running, and is the address right?", 0);
    }
    const body = (await res.json().catch(() => ({}))) as { error?: string } & T;
    if (res.status === 401) throw new AgentApiError("That access token was not accepted.", 401);
    if (!res.ok) throw new AgentApiError(body.error ?? `The agent returned an error (${res.status}).`, res.status);
    return body;
  };
  return {
    status: () => call<AgentStatus>("/status"),
    decisions: async () => (await call<{ decisions: Decision[] }>("/decisions?limit=100")).decisions,
    policy: () => call<Policy>("/policy"),
    savePolicy: (p: Policy) => call<Policy>("/policy", { method: "PUT", body: JSON.stringify(p) }),
  };
}

/** Add an approved sender to a policy (no duplicates, lowercase). */
export const withSender = (p: Policy, address: string): Policy => ({ ...p, allowlist: [...new Set([...p.allowlist, address.toLowerCase()])] });
export const withoutSender = (p: Policy, address: string): Policy => ({ ...p, allowlist: p.allowlist.filter((a) => a !== address.toLowerCase()) });
