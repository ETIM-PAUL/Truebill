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
  txHash?: string;
  dryRun?: boolean;
  explanation?: { text: string; source: "llm" | "template" };
}

export interface Policy {
  requireAllowlist: boolean;
  allowlist: string[];
  maxPerInvoice?: string;
  dailyCap?: string;
}

export interface AgentStatus {
  address: string;
  dryRun: boolean;
  explainer: "claude" | "template";
  lastBlock: string;
  paid: number;
  held: number;
  rejected: number;
  skipped: number;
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
