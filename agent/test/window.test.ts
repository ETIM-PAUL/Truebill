import { describe, expect, it } from "vitest";
import { WindowKeeper } from "../src/window.js";
import { loadConfig } from "../src/config.js";

const win = (blocks: number, txs: number, live = true) => ({ live, remainingBlocks: BigInt(blocks), remainingTxs: BigInt(txs) });

function setup(initial: ReturnType<typeof win>, o: { openFails?: string; readFails?: boolean } = {}) {
  let t = 1_000_000;
  let current = initial;
  const opens: string[] = [];
  let readCount = 0;
  const keeper = new WindowKeeper({
    net: { rest: "http://x", cosmosChainId: "c" }, mnemonic: "unused",
    now: () => t, log: () => {},
    cosmos: async () => "qor1test",
    read: async () => { readCount++; if (o.readFails) throw new Error("rest down"); return current; },
    open: async () => {
      if (o.openFails) throw new Error(o.openFails);
      opens.push("tx" + opens.length);
      current = win(17_280, 300);
      return opens.at(-1)!;
    },
  });
  return { keeper, opens, reads: () => readCount, advance: (ms: number) => { t += ms; }, set: (w: ReturnType<typeof win>) => { current = w; } };
}

describe("WindowKeeper", () => {
  it("leaves a healthy window alone", async () => {
    const s = setup(win(10_000, 200));
    await s.keeper.tick();
    expect(s.opens).toEqual([]);
    expect(s.keeper.report()).toMatchObject({ auto: true, live: true, remainingBlocks: 10_000, remainingTxs: 200 });
    expect(s.keeper.report().problem).toBeUndefined();
  });

  it("renews before it runs out, on blocks or on transactions", async () => {
    for (const w of [win(3_599, 200), win(10_000, 39), win(0, 0, false)]) {
      const s = setup(w);
      await s.keeper.tick();
      expect(s.opens).toHaveLength(1);
      expect(s.keeper.report()).toMatchObject({ remainingBlocks: 17_280, remainingTxs: 300, lastTx: "tx0" });
      expect(s.keeper.report().lastRenewedAt).toBeDefined();
    }
  });

  it("does not read the chain more often than asked, but force overrides", async () => {
    const s = setup(win(10_000, 200));
    await s.keeper.tick();
    await s.keeper.tick();
    await s.keeper.tick();
    expect(s.reads()).toBe(1);
    s.advance(30_001);
    await s.keeper.tick();
    expect(s.reads()).toBe(2);
    await s.keeper.tick(true);
    expect(s.reads()).toBe(3);
  });

  it("a failed renewal is explained, backs off, then tries again", async () => {
    const s = setup(win(100, 10), { openFails: "insufficient fee" });
    await s.keeper.tick();
    const p = s.keeper.report().problem!;
    expect(p).toMatch(/could not be renewed: insufficient fee/);
    expect(p).toMatch(/cannot pay until/);
    // Within the back-off nothing more is attempted (the failure counts only once).
    let attempts = 0;
    const k = new WindowKeeper({ net: {}, mnemonic: "x", now: () => 5_000_000 + attempts * 31_000, log: () => {}, cosmos: async () => "q", read: async () => win(100, 10), open: async () => { attempts++; throw new Error("no"); } });
    await k.tick(); await k.tick(); await k.tick(); // third call is inside the 30s check interval anyway
    expect(attempts).toBe(1);
    await k.tick(true);
    expect(attempts).toBe(1); // forced check, but still inside the 5-minute back-off
  });

  it("clears the problem once a later renewal works", async () => {
    let fail = true;
    let t = 1_000_000;
    const k = new WindowKeeper({ net: {}, mnemonic: "x", now: () => t, log: () => {}, cosmos: async () => "q", read: async () => win(100, 10), open: async () => { if (fail) throw new Error("no"); return "tx"; } });
    await k.tick();
    expect(k.report().problem).toBeDefined();
    fail = false; t += 6 * 60_000;
    await k.tick();
    expect(k.report().problem).toBeUndefined();
    expect(k.report().lastTx).toBe("tx");
  });

  it("an unreadable chain is reported, never thrown, and nothing is opened blindly", async () => {
    const s = setup(win(0, 0, false), { readFails: true });
    await expect(s.keeper.tick()).resolves.toBeUndefined();
    expect(s.opens).toEqual([]);
    expect(s.keeper.report().problem).toMatch(/Could not read the EVM window: rest down/);
  });

  it("overlapping ticks open only one window", async () => {
    const s = setup(win(0, 0, false));
    await Promise.all([s.keeper.tick(true), s.keeper.tick(true), s.keeper.tick(true)]);
    expect(s.opens).toHaveLength(1);
  });
});

describe("window config", () => {
  const base = { AGENT_PRIVATE_KEY: "0x" + "1".repeat(64), BUSINESS_REGISTRY: "0x" + "2".repeat(40), INVOICE_ANCHOR: "0x" + "3".repeat(40), AGENT_MNEMONIC: "m", STORE_ORIGINS: "https://s.example" };
  it("testnet defaults to the post-quantum lane, which needs no window", () => {
    expect(loadConfig(base)).toMatchObject({ txLane: "pq", autoWindow: false, restUrl: "https://api-testnet.qore.host", cosmosChainId: "qorechain-diana" });
  });
  it("the classical lane turns window renewal on", () => {
    expect(loadConfig({ ...base, AGENT_TX_LANE: "evm" })).toMatchObject({ txLane: "evm", autoWindow: true });
    expect(loadConfig({ ...base, AGENT_TX_LANE: "evm", AGENT_AUTO_WINDOW: "false" }).autoWindow).toBe(false);
  });
  it("refuses an unknown lane, and the pq lane without a REST endpoint", () => {
    expect(() => loadConfig({ ...base, AGENT_TX_LANE: "fast" })).toThrow(/AGENT_TX_LANE/);
    expect(() => loadConfig({ ...base, CHAIN_ID: "31337", AGENT_TX_LANE: "pq" })).toThrow(/QORE_REST_URL/);
  });
  it("a local chain with no REST endpoint uses the EVM lane and no window renewal", () => {
    expect(loadConfig({ ...base, CHAIN_ID: "31337" })).toMatchObject({ txLane: "evm", autoWindow: false, restUrl: undefined });
  });
  it("a REST endpoint can be supplied for another chain", () => {
    expect(loadConfig({ ...base, CHAIN_ID: "31337", QORE_REST_URL: "http://r/" })).toMatchObject({ txLane: "pq", restUrl: "http://r" });
    expect(loadConfig({ ...base, CHAIN_ID: "31337", QORE_REST_URL: "http://r/", AGENT_TX_LANE: "evm" })).toMatchObject({ autoWindow: true });
  });
});
