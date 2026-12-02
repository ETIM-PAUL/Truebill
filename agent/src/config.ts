import { isAddress, type Address, type Hex } from "viem";

export interface AgentConfig {
  rpcUrl: string;
  chainId: number;
  registry: Address;
  anchor: Address;
  token: Address;
  /** EVM key the agent pays from. Use a dedicated, limited-funds testnet key. */
  privateKey: Hex;
  /** 24-word phrase the agent's ML-KEM key derives from (the same phrase used to register the agent's address). */
  mnemonic: string;
  kemIndex: number;
  fromBlock: bigint;
  pollSeconds: number;
  maxTotalUnits?: bigint;
  dryRun: boolean;
  logFile: string;
  stateFile: string;
  /** Envelope stores the agent will fetch from. Required. */
  storeOrigins: string[];
  policyFile: string;
  /** Dashboard API. Off unless AGENT_API_TOKEN (16+ chars) is set. Binds to 127.0.0.1 unless AGENT_API_HOST says otherwise. */
  apiToken?: string;
  apiPort: number;
  /** Interface the dashboard API listens on. Default 127.0.0.1; set 0.0.0.0 when a host proxies to it (Fly.io). */
  apiHost: string;
  apiAllowOrigin?: string;
  /** Optional: a model writes the plain-English explanations (it can never change a decision). Without a key a deterministic template is used. */
  anthropicApiKey?: string;
  anthropicModel?: string;
  openaiApiKey?: string;
  openaiModel?: string;
  /** Which provider to use when both keys are set. Default: openai. */
  explainerProvider?: "openai" | "anthropic" | "template";
  /** QoreChain REST endpoint used to read and reopen the agent's EVM window. Unset on chains without windows (local anvil). */
  restUrl?: string;
  cosmosChainId: string;
  /**
   * How payments are sent. "pq" (default when a REST endpoint is known): native-lane transactions that carry a post-quantum
   * signature and need no EVM window. "evm": classical EVM transactions (needs a live window; see autoWindow).
   */
  txLane: "pq" | "evm";
  /** Reopen the EVM window automatically (default on when restUrl is set). */
  autoWindow: boolean;
}

const need = (env: Record<string, string | undefined>, k: string): string => {
  const v = env[k];
  if (!v) throw new Error(`Missing ${k}. See agent/.env.example.`);
  return v;
};
const addr = (env: Record<string, string | undefined>, k: string): Address => {
  const v = need(env, k);
  if (!isAddress(v)) throw new Error(`${k} is not a valid 0x address.`);
  return v;
};

export function loadConfig(env: Record<string, string | undefined> = process.env): AgentConfig {
  const pk = need(env, "AGENT_PRIVATE_KEY");
  if (!/^0x[0-9a-fA-F]{64}$/.test(pk)) throw new Error("AGENT_PRIVATE_KEY must be 0x followed by 64 hex characters.");
  return {
    rpcUrl: env.RPC_URL ?? "https://evm-testnet.qore.host",
    chainId: Number(env.CHAIN_ID ?? 9800),
    registry: addr(env, "BUSINESS_REGISTRY"),
    anchor: addr(env, "INVOICE_ANCHOR"),
    token: (env.PAY_TOKEN as Address | undefined) ?? "0x97143B771D34ddb9130b807b135Ae675A5a963CA",
    privateKey: pk as Hex,
    mnemonic: need(env, "AGENT_MNEMONIC"),
    kemIndex: Number(env.AGENT_KEM_INDEX ?? 0),
    fromBlock: BigInt(env.FROM_BLOCK ?? 0),
    pollSeconds: Number(env.POLL_SECONDS ?? 15),
    maxTotalUnits: env.MAX_TOTAL_UNITS ? BigInt(env.MAX_TOTAL_UNITS) : undefined,
    dryRun: env.DRY_RUN === "1" || env.DRY_RUN === "true",
    logFile: env.LOG_FILE ?? "./decisions.jsonl",
    stateFile: env.STATE_FILE ?? "./agent-state.json",
    storeOrigins: need(env, "STORE_ORIGINS").split(",").map((x) => x.trim().replace(/\/+$/, "")).filter(Boolean).map((o) => { try { return new URL(o).origin; } catch { throw new Error(`STORE_ORIGINS entry "${o}" is not a URL.`); } }),
    policyFile: env.POLICY_FILE ?? "./policy.json",
    apiToken: env.AGENT_API_TOKEN || undefined,
    apiPort: Number(env.AGENT_API_PORT ?? 8788),
    apiHost: env.AGENT_API_HOST || "127.0.0.1",
    apiAllowOrigin: env.AGENT_API_ALLOW_ORIGIN || undefined,
    anthropicApiKey: env.ANTHROPIC_API_KEY || undefined,
    anthropicModel: env.ANTHROPIC_MODEL || undefined,
    openaiApiKey: env.OPENAI_API_KEY || undefined,
    openaiModel: env.OPENAI_MODEL || undefined,
    explainerProvider: (() => {
      const v = (env.EXPLAINER_PROVIDER ?? "").trim().toLowerCase();
      if (!v) return undefined;
      if (v !== "openai" && v !== "anthropic" && v !== "template") throw new Error('EXPLAINER_PROVIDER must be "openai", "anthropic" or "template".');
      return v;
    })(),
    ...(() => {
      const chainId = Number(env.CHAIN_ID ?? 9800);
      const restUrl = (env.QORE_REST_URL || (chainId === 9800 ? "https://api-testnet.qore.host" : "")).replace(/\/+$/, "") || undefined;
      const want = (env.AGENT_TX_LANE ?? "").trim().toLowerCase();
      if (want && want !== "pq" && want !== "evm") throw new Error('AGENT_TX_LANE must be "pq" or "evm".');
      if (want === "pq" && !restUrl) throw new Error('AGENT_TX_LANE=pq needs QORE_REST_URL (a QoreChain REST endpoint).');
      const txLane = (want || (restUrl ? "pq" : "evm")) as "pq" | "evm";
      // A window is only needed for classical EVM transactions.
      return { restUrl, cosmosChainId: env.COSMOS_CHAIN_ID || "qorechain-diana", txLane, autoWindow: txLane === "evm" && !!restUrl && !/^(0|false|off)$/i.test(env.AGENT_AUTO_WINDOW ?? "") };
    })(),
  };
}
