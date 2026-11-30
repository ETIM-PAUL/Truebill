import { createPublicClient, defineChain, http, type Address, type PublicClient } from "viem";

export type NetworkName = "testnet" | "local";

export interface Net {
  name: NetworkName;
  evmChainId: number;
  cosmosChainId?: string;
  rpc: string;
  rest?: string;
  explorer?: string;
  /** Existing stablecoin to pay in. Undefined on local: a mock token is deployed. */
  token?: Address;
  /** Real PQC precompile available (testnet) vs a test-only always-true verifier (local anvil). */
  hasPrecompile: boolean;
}

export const NETWORKS: Record<NetworkName, Net> = {
  testnet: {
    name: "testnet",
    evmChainId: 9800,
    cosmosChainId: "qorechain-diana",
    rpc: "https://evm-testnet.qore.host",
    rest: "https://api-testnet.qore.host",
    explorer: "https://explore.qore.network",
    token: "0x97143B771D34ddb9130b807b135Ae675A5a963CA",
    hasPrecompile: true,
  },
  local: { name: "local", evmChainId: 31337, rpc: "http://127.0.0.1:8545", hasPrecompile: false },
};

export const chainOf = (n: Net) =>
  defineChain({
    id: n.evmChainId,
    name: n.name === "testnet" ? "QoreChain testnet" : "anvil",
    nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
    rpcUrls: { default: { http: [n.rpc] } },
    blockExplorers: n.explorer ? { default: { name: "QoreChain Explorer", url: n.explorer } } : undefined,
  });

export const publicClientOf = (n: Net): PublicClient => createPublicClient({ chain: chainOf(n), transport: http(n.rpc) }) as PublicClient;

export const explorerTx = (n: Net, hash: string) => (n.explorer ? `${n.explorer}/tx/${hash}` : hash);
export const explorerAddress = (n: Net, a: string) => (n.explorer ? `${n.explorer}/address/${a}` : a);
