/** QoreChain's public RPC refuses eth_getLogs ranges wider than 10,000 blocks, so scans are split into smaller windows. */
export const LOG_CHUNK = 9_000n;

export function scanRanges(from: bigint, to: bigint, chunk: bigint = LOG_CHUNK): { from: bigint; to: bigint }[] {
  if (chunk < 1n) throw new Error("chunk must be positive");
  const out: { from: bigint; to: bigint }[] = [];
  for (let start = from < 0n ? 0n : from; start <= to; start += chunk) {
    const end = start + chunk - 1n < to ? start + chunk - 1n : to;
    out.push({ from: start, to: end });
  }
  return out;
}

/** Runs `fetchRange` over every window from `from` to the current head and concatenates the results in order. */
export async function scanLogs<T>(getHead: () => Promise<bigint>, from: bigint, fetchRange: (r: { from: bigint; to: bigint }) => Promise<T[]>): Promise<T[]> {
  const head = await getHead();
  const all: T[] = [];
  for (const r of scanRanges(from, head)) all.push(...(await fetchRange(r)));
  return all;
}
