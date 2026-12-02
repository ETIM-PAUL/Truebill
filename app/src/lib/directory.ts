import type { Address } from "viem";
import { viemBusinessDirectory, type BusinessDirectory } from "truebill-verify/viem";
import { ANCHOR_FROM_BLOCK } from "./config";
import { crossVmSource } from "./crossvm";

let cached: { client: unknown; registry: Address; dir: BusinessDirectory } | null = null;

/**
 * One registry directory per page (it remembers what it has read, so only the first look-alike check scans the chain).
 * The registry was deployed a few blocks before the anchor, so the anchor's start block is a safe lower bound.
 */
export function registryDirectory(client: unknown, registry: Address): BusinessDirectory {
  if (!cached || cached.client !== client || cached.registry !== registry) {
    cached = { client, registry, dir: viemBusinessDirectory(client as never, registry, ANCHOR_FROM_BLOCK > 20n ? ANCHOR_FROM_BLOCK - 20n : 0n, crossVmSource) };
  }
  return cached.dir;
}
