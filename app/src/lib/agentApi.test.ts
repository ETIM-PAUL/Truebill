import { describe, expect, it } from "vitest";
import { AgentApiError, agentClient, withSender, withoutSender } from "./agentApi";

const A = "0xAbCdEf0123456789abcdef0123456789ABCDEF01";

describe("policy helpers", () => {
  it("adds a sender once, lowercased, and removes it", () => {
    const p = { requireAllowlist: true, allowlist: [] };
    const q = withSender(withSender(p, A), A.toLowerCase());
    expect(q.allowlist).toEqual([A.toLowerCase()]);
    expect(withoutSender(q, A).allowlist).toEqual([]);
    expect(p.allowlist).toEqual([]); // not mutated
  });
});

describe("agentClient", () => {
  const mk = (res: () => Response | Promise<Response>) => agentClient("http://a", "tok", (async () => res()) as unknown as typeof fetch);
  it("sends the bearer token and returns decisions", async () => {
    let auth = "";
    const c = agentClient("http://a", "tok", (async (_u: string, init: RequestInit) => { auth = (init.headers as Record<string, string>).authorization!; return new Response(JSON.stringify({ decisions: [{ key: "0x1" }] })); }) as unknown as typeof fetch);
    expect(await c.decisions()).toEqual([{ key: "0x1" }]);
    expect(auth).toBe("Bearer tok");
  });
  it("explains a wrong token, an offline agent and server messages", async () => {
    await expect(mk(() => new Response("{}", { status: 401 })).status()).rejects.toThrow(/token was not accepted/);
    await expect(agentClient("http://a", "t", (async () => { throw new Error("x"); }) as unknown as typeof fetch).status()).rejects.toThrow(/Cannot reach the agent/);
    await expect(mk(() => new Response(JSON.stringify({ error: "bad cap" }), { status: 400 })).policy()).rejects.toThrow("bad cap");
    await expect(mk(() => new Response("{}", { status: 401 })).status()).rejects.toBeInstanceOf(AgentApiError);
  });
});
