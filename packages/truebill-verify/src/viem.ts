/**
 * The one chain adapter both callers use (web app in the browser, agent in Node): viem reads -> ChainReader.
 * Separate entry point so the core checks stay free of viem.
 */
import { hexToBytes, keccak256, parseAbiItem, stringToBytes, type Address, type PublicClient } from "viem";
import { businessRegistryReadAbi, invoiceAnchorReadAbi } from "./abi.js";
import type { AnchorRecord, BusinessRecord, ChainReader } from "./index.js";
import { findLookalikes, type DirectoryEntry, type Lookalike } from "./lookalike.js";
import { registrationsFromCalls, type CrossVmSource } from "./crossvm.js";

/** On-chain id = keccak256 of the human invoice id (InvoiceAnchor scopes it per issuer). */
export const invoiceIdBytes32 = (invoiceId: string) => keccak256(stringToBytes(invoiceId));

const registeredEvent = parseAbiItem(
  "event BusinessRegistered(address indexed account, string name, bytes mldsaPubKey, bytes mlkemPubKey, address payout)",
);

/** QoreChain's public RPC refuses eth_getLogs ranges wider than 10,000 blocks. */
const LOG_WINDOW = 9_000n;

/** Every registered business (address and display name), read from BusinessRegistered events. */
export interface BusinessDirectory {
  list(): Promise<DirectoryEntry[]>;
}

/**
 * Reads the registry's registration events once, then only the new blocks on each call. Names cannot change after
 * registration, so the cache never goes stale. If a read fails nothing is cached past the failure, so the next call retries.
 */
export function viemBusinessDirectory(
  client: Pick<PublicClient, "getLogs" | "getBlockNumber">,
  registry: Address,
  fromBlock: bigint,
  /** Also read registrations made through post-quantum-signed native transactions, which emit no EVM logs. */
  crossVm?: CrossVmSource,
): BusinessDirectory {
  const known = new Map<string, string>();
  let next = fromBlock < 0n ? 0n : fromBlock;
  let nextCosmos = Number(next);
  let inflight: Promise<void> | null = null;

  async function refresh() {
    const head = await client.getBlockNumber();
    while (next <= head) {
      const to = next + LOG_WINDOW - 1n < head ? next + LOG_WINDOW - 1n : head;
      const logs = await client.getLogs({ address: registry, event: registeredEvent, fromBlock: next, toBlock: to });
      for (const l of logs) if (l.args.account && typeof l.args.name === "string") known.set(l.args.account.toLowerCase(), l.args.name);
      next = to + 1n; // advance only after the window succeeded
    }
    if (crossVm) {
      const { calls, scannedTo } = await crossVm(registry, nextCosmos);
      for (const r of registrationsFromCalls(calls)) known.set(r.account.toLowerCase(), r.name);
      nextCosmos = scannedTo + 1;
    }
  }

  return {
    async list() {
      inflight ??= refresh().finally(() => { inflight = null; });
      await inflight;
      return [...known].map(([account, name]) => ({ account, name }));
    },
  };
}

export function viemChainReader(
  client: Pick<PublicClient, "readContract">,
  registry: Address,
  anchor: Address,
  /** When given, the reader can also find look-alike business names. */
  directory?: BusinessDirectory,
): ChainReader {
  const reader: ChainReader = {
    async getBusiness(address): Promise<BusinessRecord> {
      const [b, registered, verified, pending] = await client.readContract({ address: registry, abi: businessRegistryReadAbi, functionName: "getBusiness", args: [address as Address] });
      return { registered, name: b.name, mldsaPublicKey: registered ? hexToBytes(b.mldsaPubKey) : new Uint8Array(), payout: b.payout, hasPendingPayoutChange: pending, verified };
    },
    async getAnchor(issuer, invoiceId): Promise<AnchorRecord | null> {
      const key = await client.readContract({ address: anchor, abi: invoiceAnchorReadAbi, functionName: "invoiceKey", args: [issuer as Address, invoiceIdBytes32(invoiceId)] });
      const inv = await client.readContract({ address: anchor, abi: invoiceAnchorReadAbi, functionName: "getInvoice", args: [key] });
      if (inv.anchoredAt === 0n) return null;
      return { issuer: inv.issuer, customer: inv.customer, invoiceHash: hexToBytes(inv.invoiceHash), amount: inv.amount, paid: inv.paidVia !== 0, disputed: inv.disputed };
    },
  };
  if (directory) {
    reader.findLookalikes = async (account, name): Promise<Lookalike[]> => {
      const hits = findLookalikes({ account, name }, await directory.list());
      return Promise.all(hits.map(async (h) => {
        const [, , verified] = await client.readContract({ address: registry, abi: businessRegistryReadAbi, functionName: "getBusiness", args: [h.account as Address] });
        return { ...h, verified };
      }));
    };
  }
  return reader;
}
