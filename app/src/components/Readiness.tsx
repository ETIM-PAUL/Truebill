import { QORECHAIN_REST_ENDPOINTS, evmWindowStatus, qorechainTestnet } from "@qorechain/evm";
import { useQuery } from "@tanstack/react-query";
import type { Address } from "viem";

/** Through the dev/preview proxy in vite.config.ts: the public REST endpoints send no CORS headers. */
const REST_PROXY: Record<number, string> = Object.fromEntries(
  Object.keys(QORECHAIN_REST_ENDPOINTS).map((id) => [Number(id), Number(id) === qorechainTestnet.id ? "/lcd-testnet" : "/lcd-mainnet"]),
);

/** The chain's own prerequisite for sending EVM transactions: an open EVM authorisation window. */
export function Readiness({ address, chainId }: { address: Address; chainId: number }) {
  const rest = REST_PROXY[chainId];
  const { data, error, isLoading } = useQuery({
    queryKey: ["evm-window", chainId, address],
    queryFn: () => evmWindowStatus({ rest: rest!, address }),
    enabled: rest !== undefined,
    refetchInterval: 15_000,
  });
  if (!rest || isLoading || error) return null; // advisory only; never block on it
  if (!data?.found || !data.live) {
    return (
      <div className="banner warn" role="status">
        This account has no live EVM authorisation window, so QoreChain will refuse transactions from it. Open one on the
        native lane (QoreX), then come back.
      </div>
    );
  }
  return (
    <p className="hint">
      EVM window live: {data.remainingBlocks.toString()} blocks, {data.remainingTxs.toString()} transactions left.
    </p>
  );
}
