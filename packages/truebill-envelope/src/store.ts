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

/** Fetches an envelope and checks the bytes hash to the sha256 in the URI. Rejects tampered or mismatched data. */
export async function getEnvelope(uri: string, fetchFn: typeof fetch = fetch): Promise<Uint8Array> {
  const m = /\/e\/([0-9a-f]{64})$/.exec(uri);
  if (!m || !HEX64.test(m[1]!)) throw new Error("Unrecognised envelope address.");
  let res: Response;
  try {
    res = await fetchFn(uri);
  } catch {
    throw new Error("Could not reach the envelope store.");
  }
  if (!res.ok) throw new Error(`The envelope was not found (${res.status}).`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if ((await sha256Hex(bytes)) !== m[1]) throw new Error("The stored envelope does not match its address. It may have been tampered with.");
  return bytes;
}
