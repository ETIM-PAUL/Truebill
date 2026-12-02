import { describe, expect, it } from "vitest";
import { checkProof, fetchProof, parseDomain, proofFileFor, proofUrl } from "../src/attest.js";

const want = { chainId: 9800, registry: "0xAE8E059713990449BAC08316FC94FDF0B97BD1F7", account: "0x4DEbee2CF613BEC051fDC26b6A5F7D1997032b8B" };

describe("parseDomain", () => {
  it("accepts a bare host or a URL and lowercases it", () => {
    expect(parseDomain("Acme.com")).toBe("acme.com");
    expect(parseDomain(" https://Shop.Acme.co.uk/ ")).toBe("shop.acme.co.uk");
  });
  it.each(["acme", "localhost", "127.0.0.1", "acme.com:8080", "acme.com/path", "http://acme.com/x", "ac me.com", "", "-a.com", "acme.c"])("rejects %s", (d) => {
    expect(() => parseDomain(d)).toThrow(/domain name/);
  });
});

describe("the published proof", () => {
  it("the file we tell businesses to publish passes its own check", () => {
    expect(checkProof(JSON.parse(proofFileFor(want)), want)).toBeNull();
  });
  it("is found among several entries (one domain, several businesses)", () => {
    const other = { chainId: 9800, registry: want.registry, account: "0x" + "9".repeat(40) };
    expect(checkProof({ truebill: [other, { chainId: 9800, registry: want.registry, account: want.account }] }, want)).toBeNull();
  });
  it("refuses a file for someone else, another chain, another registry, or nothing", () => {
    expect(checkProof({ truebill: { chainId: 9800, registry: want.registry, account: "0x" + "9".repeat(40) } }, want)).toMatch(/does not name/);
    expect(checkProof({ truebill: { chainId: 1, registry: want.registry, account: want.account } }, want)).toMatch(/chain 1/);
    expect(checkProof({ truebill: { chainId: 9800, registry: "0x" + "1".repeat(40), account: want.account } }, want)).toMatch(/different registry/);
    expect(checkProof({}, want)).toMatch(/no "truebill"/);
    expect(checkProof(null, want)).toMatch(/no "truebill"/);
    expect(checkProof("x", want)).toMatch(/no "truebill"/);
  });
});

describe("fetchProof", () => {
  const ok = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;
  it("fetches the well-known path over https and refuses redirects", async () => {
    let seen: { url: string; redirect?: RequestRedirect } = { url: "" };
    const f = (async (url: string, init?: RequestInit) => { seen = { url, redirect: init?.redirect }; return new Response("{}"); }) as unknown as typeof fetch;
    await fetchProof("acme.com", f);
    expect(seen).toEqual({ url: proofUrl("acme.com"), redirect: "error" });
    expect(seen.url).toBe("https://acme.com/.well-known/truebill.json");
  });
  it("explains each way it can fail", async () => {
    await expect(fetchProof("acme.com", ok("", 404))).rejects.toThrow(/answered 404/);
    await expect(fetchProof("acme.com", ok("<html>"))).rejects.toThrow(/not valid JSON/);
    await expect(fetchProof("acme.com", ok("x".repeat(9000)))).rejects.toThrow(/too large/);
    await expect(fetchProof("acme.com", (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch)).rejects.toThrow(/Could not fetch/);
  });
});
