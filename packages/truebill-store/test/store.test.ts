import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createStore } from "../src/index.js";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
let base = "";
let dir = "";
let server: ReturnType<typeof createStore>;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-store-"));
  server = createStore({ dir, maxBytes: 1024 });
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const put = (h: string, body: Uint8Array | string) => fetch(`${base}/e/${h}`, { method: "PUT", body: body as BodyInit });

describe("truebill-store quota", () => {
  it("refuses new envelopes once the total cap is reached, but still accepts repeats of stored ones", async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "tb-store-q-"));
    const srv = createStore({ dir: d, maxBytes: 1024, maxTotalBytes: 100 });
    await new Promise<void>((r) => srv.listen(0, r));
    const b = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const a1 = new Uint8Array(60).fill(1), a2 = new Uint8Array(60).fill(2);
    const p = (x: Uint8Array) => fetch(`${b}/e/${sha(x)}`, { method: "PUT", body: x as BodyInit });
    expect((await p(a1)).status).toBe(201);
    expect((await p(a2)).status).toBe(507);
    expect((await fetch(`${b}/e/${sha(a2)}`)).status).toBe(404);
    expect((await p(a1)).status).toBe(201); // idempotent repeat costs nothing
    srv.close();
    // the cap survives a restart (existing files are counted)
    const srv2 = createStore({ dir: d, maxBytes: 1024, maxTotalBytes: 100 });
    await new Promise<void>((r) => srv2.listen(0, r));
    const b2 = `http://127.0.0.1:${(srv2.address() as AddressInfo).port}`;
    expect((await fetch(`${b2}/e/${sha(a2)}`, { method: "PUT", body: a2 as BodyInit })).status).toBe(507);
    srv2.close();
    fs.rmSync(d, { recursive: true, force: true });
  });
});

describe("truebill-store", () => {
  it("stores and returns bytes by their sha256", async () => {
    const b = new Uint8Array([1, 2, 3, 250]);
    const h = sha(b);
    expect((await put(h, b)).status).toBe(201);
    const r = await fetch(`${base}/e/${h}`);
    expect(r.status).toBe(200);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(b);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("is idempotent", async () => {
    const b = new Uint8Array([9, 9]);
    expect((await put(sha(b), b)).status).toBe(201);
    expect((await put(sha(b), b)).status).toBe(201);
  });

  it("rejects a body that does not match the address, and stores nothing", async () => {
    const h = sha(new Uint8Array([1]));
    expect((await put(h, new Uint8Array([2]))).status).toBe(400);
    expect((await fetch(`${base}/e/${h}`)).status).toBe(404);
  });

  it("rejects empty and oversize bodies", async () => {
    expect((await put(sha(new Uint8Array()), new Uint8Array())).status).toBe(400);
    const big = new Uint8Array(2000).fill(7);
    expect((await put(sha(big), big)).status).toBe(413);
  });

  it("404s for unknown hashes and ignores malformed or traversal paths", async () => {
    expect((await fetch(`${base}/e/${"0".repeat(64)}`)).status).toBe(404);
    expect((await fetch(`${base}/e/..%2F..%2Fetc%2Fpasswd`)).status).toBe(404);
    expect((await fetch(`${base}/e/ABC`)).status).toBe(404);
    expect((await fetch(`${base}/e/${"A".repeat(64)}`)).status).toBe(404); // uppercase is not canonical
    expect((await fetch(`${base}/`)).status).toBe(404);
  });

  it("rejects other methods; answers CORS preflight and health", async () => {
    expect((await fetch(`${base}/e/${"0".repeat(64)}`, { method: "DELETE" })).status).toBe(405);
    expect((await fetch(`${base}/e/${"0".repeat(64)}`, { method: "OPTIONS" })).status).toBe(204);
    expect(await (await fetch(`${base}/health`)).text()).toBe("ok");
  });

  it("only ever writes files named by a 64-hex hash", async () => {
    const names = fs.readdirSync(dir);
    expect(names.every((n) => /^[0-9a-f]{64}$/.test(n))).toBe(true);
  });
});
