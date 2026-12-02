import { describe, expect, it } from "vitest";
import { AgentApiError, agentClient, describeWindow, withSender, withoutSender } from "./agentApi";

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

describe("describeWindow", () => {
  it("an old agent that reports nothing is not shown as broken", () => expect(describeWindow(undefined).tone).toBe("off"));
  it("a healthy window says how long is left and that it renews itself", () => {
    const d = describeWindow({ auto: true, live: true, remainingBlocks: 16_000, remainingTxs: 290 });
    expect(d).toMatchObject({ tone: "ok" });
    expect(d.text).toMatch(/Open, about 4 h \d+ min and 290 transactions left\. The agent renews it by itself\./);
  });
  it("a low window is a warning", () => expect(describeWindow({ auto: true, live: true, remainingBlocks: 1_000, remainingTxs: 290 }).tone).toBe("warn"));
  it("a closed window is bad and says the agent cannot pay", () => expect(describeWindow({ auto: true, live: false, remainingBlocks: 0, remainingTxs: 0 })).toMatchObject({ tone: "bad", text: expect.stringMatching(/cannot pay/) }));
  it("a failed renewal surfaces the problem", () => expect(describeWindow({ auto: true, live: true, remainingBlocks: 9_000, remainingTxs: 200, problem: "could not be renewed" })).toMatchObject({ tone: "bad", problem: "could not be renewed" }));
  it("manual mode says so", () => expect(describeWindow({ auto: false, live: true, remainingBlocks: 9_000, remainingTxs: 200 }).text).toMatch(/Not renewed automatically/));
  it("an unreadable window with no data yet", () => expect(describeWindow({ auto: true }).text).toMatch(/Not checked yet/));
});
