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
