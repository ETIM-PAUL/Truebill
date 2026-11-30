/** Fetch sealed envelopes from a content-addressed store (truebill-store) and verify them against their own address. */

const HEX64 = /^[0-9a-f]{64}$/;

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = await globalThis.crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Uploads bytes and returns their URI: `<base>/e/<sha256>`. Throws a plain-English Error on failure. */
export async function putEnvelope(base: string, bytes: Uint8Array, fetchFn: typeof fetch = fetch): Promise<string> {
  const hash = await sha256Hex(bytes);
  const uri = `${base.replace(/\/+$/, "")}/e/${hash}`;
  let res: Response;
  try {
    res = await fetchFn(uri, { method: "PUT", body: bytes as BodyInit, headers: { "content-type": "application/octet-stream" } });
  } catch {
    throw new Error("Could not reach the envelope store. Nothing was anchored; check the store is running and try again.");
  }
  if (!res.ok) throw new Error(`The envelope store refused the upload (${res.status}). Nothing was anchored.`);
  return uri;
}

export interface GetEnvelopeOptions {
  fetchFn?: typeof fetch;
  /**
   * Origins (scheme://host[:port]) the envelope may be fetched from. The URI comes from on-chain data written by
   * anyone, so a caller that acts automatically MUST set this; otherwise an attacker can make it request any address.
   */
  allowedOrigins?: string[];
  /** Larger responses are refused (and never fully read). Default 256 KiB, the store's own cap. */
  maxBytes?: number;
  timeoutMs?: number;
}

export const DEFAULT_MAX_ENVELOPE_BYTES = 256 * 1024;

/**
 * Fetches an envelope and checks the bytes hash to the sha256 in the URI. Rejects tampered or mismatched data,
 * untrusted origins, redirects, oversize bodies and slow servers.
 */
export async function getEnvelope(uri: string, opts: typeof fetch | GetEnvelopeOptions = {}): Promise<Uint8Array> {
  const o: GetEnvelopeOptions = typeof opts === "function" ? { fetchFn: opts } : opts;
  const fetchFn = o.fetchFn ?? fetch;
  const max = o.maxBytes ?? DEFAULT_MAX_ENVELOPE_BYTES;
  const m = /\/e\/([0-9a-f]{64})$/.exec(uri);
  if (!m || !HEX64.test(m[1]!)) throw new Error("Unrecognised envelope address.");
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new Error("Unrecognised envelope address.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Unrecognised envelope address.");
  if (o.allowedOrigins && !o.allowedOrigins.some((a) => a.replace(/\/+$/, "") === url.origin)) {
    throw new Error(`The envelope is stored at ${url.origin}, which is not a trusted store.`);
  }
  let res: Response;
  try {
    res = await fetchFn(uri, { redirect: "error", signal: AbortSignal.timeout(o.timeoutMs ?? 10_000) });
  } catch {
    throw new Error("Could not reach the envelope store.");
  }
  if (!res.ok) throw new Error(`The envelope was not found (${res.status}).`);
  const declared = Number(res.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > max) {
    void res.body?.cancel();
    throw new Error("The stored envelope is larger than allowed.");
  }
  // Read at most max+1 bytes: never trust content-length alone.
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (res.body) {
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > max) {
          void reader.cancel();
          throw new Error("The stored envelope is larger than allowed.");
        }
        chunks.push(value);
      }
    } catch (e) {
      if (e instanceof Error && /larger than allowed/.test(e.message)) throw e;
      throw new Error("Could not reach the envelope store.");
    }
  }
  const bytes = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) { bytes.set(c, off); off += c.length; }
  if ((await sha256Hex(bytes)) !== m[1]) throw new Error("The stored envelope does not match its address. It may have been tampered with.");
  return bytes;
}
