import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgentApi, readDecisions } from "../src/api.js";
import { FilePolicy } from "../src/policy.js";

const TOKEN = "t".repeat(24);
let base = "", dir = "";
let server: ReturnType<typeof createAgentApi>;
const H = { authorization: `Bearer ${TOKEN}` };
const A = "0x1111111111111111111111111111111111111111";

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-api-"));
  const log = path.join(dir, "decisions.jsonl");
  fs.writeFileSync(log, [1, 2, 3].map((n) => JSON.stringify({ ts: `2026-11-30T00:00:0${n}Z`, key: `0x0${n}`, action: "HOLD", reasons: [`r${n}`] })).join("\n") + "\n{torn line\n");
  server = createAgentApi({ token: TOKEN, logFile: log, policy: new FilePolicy(path.join(dir, "policy.json")), status: () => ({ address: A, paid: 1 }) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

describe("agent dashboard API", () => {
  it("refuses a short token at startup", () => {
    expect(() => createAgentApi({ token: "short", logFile: "x", policy: new FilePolicy("y"), status: () => ({}) })).toThrow(/16 characters/);
  });
  it("401s without or with a wrong token on every route", async () => {
    for (const [method, p] of [["GET", "/status"], ["GET", "/decisions"], ["GET", "/policy"], ["PUT", "/policy"]] as const) {
      expect((await fetch(base + p, { method })).status).toBe(401);
      expect((await fetch(base + p, { method, headers: { authorization: "Bearer " + "x".repeat(24) } })).status).toBe(401);
    }
  });
  it("answers CORS preflight for the configured dashboard origin only", async () => {
    const r = await fetch(base + "/policy", { method: "OPTIONS" });
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
  });
  it("serves status and the newest decisions first, skipping torn lines", async () => {
    expect(await (await fetch(base + "/status", { headers: H })).json()).toMatchObject({ address: A, paid: 1 });
    const d = (await (await fetch(base + "/decisions?limit=2", { headers: H })).json()) as { decisions: { key: string }[] };
    expect(d.decisions.map((x) => x.key)).toEqual(["0x03", "0x02"]);
    expect(readDecisions(path.join(dir, "nope.jsonl"), 5)).toEqual([]);
  });
  it("reads and updates the policy, validating input", async () => {
    expect(await (await fetch(base + "/policy", { headers: H })).json()).toEqual({ requireAllowlist: false, allowlist: [] });
    const put = (body: string) => fetch(base + "/policy", { method: "PUT", headers: { ...H, "content-type": "application/json" }, body });
    const ok = await put(JSON.stringify({ requireAllowlist: true, allowlist: [A.toUpperCase().replace("0X", "0x")], dailyCap: "1000" }));
    expect(ok.status).toBe(200);
    expect(await (await fetch(base + "/policy", { headers: H })).json()).toEqual({ requireAllowlist: true, allowlist: [A], dailyCap: "1000" });
    const bad = await put(JSON.stringify({ requireAllowlist: true, allowlist: ["nope"] }));
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/0x address/);
    expect((await put("{not json")).status).toBe(400);
    expect((await put(JSON.stringify({ x: "y".repeat(70_000) }))).status).toBe(413);
    expect(await (await fetch(base + "/policy", { headers: H })).json()).toMatchObject({ allowlist: [A] }); // unchanged by bad input
  });
  it("404s unknown routes", async () => {
    expect((await fetch(base + "/wallet", { headers: H })).status).toBe(404);
  });
});

describe("agent dashboard API on the public internet", () => {
  const open = async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "tb-api2-"));
    const s = createAgentApi({ token: TOKEN, logFile: path.join(d, "l.jsonl"), policy: new FilePolicy(path.join(d, "p.json")), status: () => ({ address: A }) });
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return { s, d, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
  };
  it("answers /health without a token and reveals nothing", async () => {
    const { s, d, url } = await open();
    const r = await fetch(url + "/health");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
    s.close(); fs.rmSync(d, { recursive: true, force: true });
  });
  it("shuts a client out after 10 wrong tokens, even if the next one is right", async () => {
    const { s, d, url } = await open();
    for (let i = 0; i < 10; i++) expect((await fetch(url + "/status", { headers: { authorization: "Bearer wrong-wrong-wrong-" + i } })).status).toBe(401);
    expect((await fetch(url + "/status", { headers: { authorization: "Bearer wrong-again-again-xx" } })).status).toBe(429);
    expect((await fetch(url + "/status", { headers: H })).status).toBe(429);
    s.close(); fs.rmSync(d, { recursive: true, force: true });
  });
  it("counts clients separately by the host's client-ip header", async () => {
    const { s, d, url } = await open();
    for (let i = 0; i < 10; i++) await fetch(url + "/status", { headers: { "fly-client-ip": "1.1.1.1", authorization: "Bearer bad-bad-bad-bad-" + i } });
    expect((await fetch(url + "/status", { headers: { "fly-client-ip": "1.1.1.1", ...H } })).status).toBe(429);
    expect((await fetch(url + "/status", { headers: { "fly-client-ip": "2.2.2.2", ...H } })).status).toBe(200);
    s.close(); fs.rmSync(d, { recursive: true, force: true });
  });
});

describe("dashboard CORS with several allowed origins", () => {
  it("echoes a listed origin and names the first one for anyone else", async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "tb-api3-"));
    const s = createAgentApi({ token: TOKEN, logFile: path.join(d, "l.jsonl"), policy: new FilePolicy(path.join(d, "p.json")), status: () => ({}), allowOrigin: "https://a.example, https://b.example/" });
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const o = async (origin: string) => (await fetch(url + "/policy", { method: "OPTIONS", headers: { origin } })).headers.get("access-control-allow-origin");
    expect(await o("https://b.example")).toBe("https://b.example");
    expect(await o("https://a.example")).toBe("https://a.example");
    expect(await o("https://evil.example")).toBe("https://a.example");
    s.close(); fs.rmSync(d, { recursive: true, force: true });
  });
});
