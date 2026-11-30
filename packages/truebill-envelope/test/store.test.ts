import { describe, expect, it } from "vitest";
import { getEnvelope, sha256Hex } from "../src/store.js";

const bytes = new Uint8Array([5, 6, 7]);
const resp = (b: Uint8Array, init: ResponseInit = {}) => new Response(b as BodyInit, init);
const asFetch = (f: (u: string, i?: RequestInit) => Response | Promise<Response>) => f as unknown as typeof fetch;

describe("getEnvelope", () => {
  it("returns verified bytes (legacy fetch argument still works)", async () => {
    const h = await sha256Hex(bytes);
    expect(await getEnvelope(`http://s/e/${h}`, asFetch(() => resp(bytes)))).toEqual(bytes);
  });

  it("refuses origins that are not on the allowlist BEFORE making any request", async () => {
    const h = await sha256Hex(bytes);
    let called = false;
    const f = asFetch(() => { called = true; return resp(bytes); });
    await expect(getEnvelope(`http://169.254.169.254/e/${h}`, { fetchFn: f, allowedOrigins: ["https://store.example"] })).rejects.toThrow(/not a trusted store/);
    await expect(getEnvelope(`http://localhost:9999/e/${h}`, { fetchFn: f, allowedOrigins: ["http://localhost:8787"] })).rejects.toThrow(/not a trusted store/);
    expect(called).toBe(false);
    // a look-alike host and a userinfo trick are different origins
    await expect(getEnvelope(`https://store.example.evil.com/e/${h}`, { fetchFn: f, allowedOrigins: ["https://store.example"] })).rejects.toThrow(/not a trusted store/);
    await expect(getEnvelope(`https://store.example@evil.com/e/${h}`, { fetchFn: f, allowedOrigins: ["https://store.example"] })).rejects.toThrow(/not a trusted store/);
    expect(called).toBe(false);
    expect(await getEnvelope(`https://store.example/e/${h}`, { fetchFn: asFetch(() => resp(bytes)), allowedOrigins: ["https://store.example/"] })).toEqual(bytes);
  });

  it("only http(s) and the /e/<sha256> shape", async () => {
    const h = await sha256Hex(bytes);
    const f = asFetch(() => resp(bytes));
    await expect(getEnvelope(`file:///etc/passwd/e/${h}`, f)).rejects.toThrow(/Unrecognised/);
    await expect(getEnvelope(`ftp://s/e/${h}`, f)).rejects.toThrow(/Unrecognised/);
    await expect(getEnvelope("http://s/e/xyz", f)).rejects.toThrow(/Unrecognised/);
  });

  it("refuses redirects (the request is made with redirect:error)", async () => {
    const h = await sha256Hex(bytes);
    let seen: RequestInit | undefined;
    await getEnvelope(`http://s/e/${h}`, asFetch((_u, i) => { seen = i; return resp(bytes); }));
    expect(seen?.redirect).toBe("error");
    expect(seen?.signal).toBeDefined();
  });

  it("refuses oversize bodies, by declared length and by actually streaming past the cap", async () => {
    const big = new Uint8Array(2000).fill(1);
    const h = await sha256Hex(big);
    await expect(getEnvelope(`http://s/e/${h}`, { fetchFn: asFetch(() => resp(big, { headers: { "content-length": "2000" } })), maxBytes: 1000 })).rejects.toThrow(/larger than allowed/);
    // a server that lies about (or omits) content-length
    await expect(getEnvelope(`http://s/e/${h}`, { fetchFn: asFetch(() => resp(big, { headers: { "content-length": "10" } })), maxBytes: 1000 })).rejects.toThrow(/larger than allowed/);
    await expect(getEnvelope(`http://s/e/${h}`, { fetchFn: asFetch(() => resp(big)), maxBytes: 1000 })).rejects.toThrow(/larger than allowed/);
    expect(await getEnvelope(`http://s/e/${h}`, { fetchFn: asFetch(() => resp(big)), maxBytes: 2000 })).toEqual(big);
  });

  it("reports unreachable, missing and tampered distinctly", async () => {
    const h = await sha256Hex(bytes);
    await expect(getEnvelope(`http://s/e/${h}`, asFetch(() => { throw new Error("x"); }))).rejects.toThrow(/Could not reach/);
    await expect(getEnvelope(`http://s/e/${h}`, asFetch(() => resp(new Uint8Array(), { status: 404 })))).rejects.toThrow(/not found \(404\)/);
    await expect(getEnvelope(`http://s/e/${h}`, asFetch(() => resp(new Uint8Array([9]))))).rejects.toThrow(/tampered/);
  });
});
