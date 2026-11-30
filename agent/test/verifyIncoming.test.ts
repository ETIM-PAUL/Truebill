import { describe, expect, it } from "vitest";
import { viemChainReader } from "truebill-verify/viem";
import { customerKeys, fakeViemClient, scenarios, stranger } from "truebill-verify/testing";
import { verifyIncoming } from "../src/verifyIncoming.js";

const REGISTRY = "0x5555555555555555555555555555555555555555";
const ANCHOR = "0x6666666666666666666666666666666666666666";

// The agent runs THE SAME scenarios as the verify package and the web app, through the real viem adapter.
describe("agent verifyIncoming runs the shared scenarios", () => {
  for (const sc of scenarios()) {
    it(sc.name, async () => {
      const out = await verifyIncoming({
        envelope: sc.envelope, keys: customerKeys.seal, agentAddress: sc.opener, maxTotal: sc.maxTotal,
        chain: viemChainReader(fakeViemClient(sc.world), REGISTRY, ANCHOR),
      });
      expect(out.ok).toBe(true);
      if (!out.ok) return;
      expect(out.result.checks.filter((c) => !c.passed).map((c) => c.id)).toEqual(sc.failed);
      expect(out.result.verified).toBe(sc.failed.length === 0);
    });
  }

  it("an envelope sealed to someone else is NOT_FOR_US, never verified", async () => {
    const sc = scenarios()[0]!;
    const out = await verifyIncoming({ envelope: sc.envelope, keys: stranger.seal, agentAddress: sc.opener, chain: viemChainReader(fakeViemClient(sc.world), REGISTRY, ANCHOR) });
    expect(out).toMatchObject({ ok: false, reason: "NOT_FOR_US" });
  });

  it("garbage bytes are UNREADABLE, not a crash", async () => {
    const sc = scenarios()[0]!;
    const out = await verifyIncoming({ envelope: new Uint8Array([1, 2, 3]), keys: customerKeys.seal, agentAddress: sc.opener, chain: viemChainReader(fakeViemClient(sc.world), REGISTRY, ANCHOR) });
    expect(out.ok).toBe(false);
  });
});
