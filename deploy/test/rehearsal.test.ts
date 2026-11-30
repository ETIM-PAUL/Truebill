/**
 * Full rehearsal of the testnet runbook on a local anvil chain (skipped if anvil or the forge artifacts are missing):
 * keys -> deploy -> seed businesses -> demo invoices (genuine, scam, tampered) -> the real agent pays only the genuine one.
 * The native-lane steps (PQC key registration, EVM window) and the real precompile are testnet-only and are covered
 * separately (offline signing tests + the one-off live smoke test in the CLI).
 */
import { execSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestClient, http, parseEther, type Address } from "viem";
import { createStore } from "../../packages/truebill-store/src/index";
import { viemChainReader } from "truebill-verify/viem";
import { Agent } from "../../agent/src/agent";
import { MemoryLog } from "../../agent/src/log";
import { MemoryState } from "../../agent/src/state";
import { generateAccounts, type SeedAccounts } from "../src/accounts";
import { deployContracts, evmWallet, OUT_DIR, type Deployment } from "../src/deploy";
import { NETWORKS, chainOf, publicClientOf, type Net } from "../src/network";
import { patchReadme, renderAddresses } from "../src/report";
import { fundCustomerLocal, seedBusinesses, sendDemoInvoice, type SeedCtx } from "../src/seed";

const have = (() => {
  try { execSync("anvil --version", { stdio: "ignore" }); } catch { return false; }
  return ["BusinessRegistry", "InvoiceAnchor", "MockTokens", "AlwaysTrueVerifier"].every((n) => fs.existsSync(path.join(OUT_DIR, `${n}.sol`)));
})();

const PORT = 18546;
const net: Net = { ...NETWORKS.local, rpc: `http://127.0.0.1:${PORT}` };

describe.skipIf(!have)("deploy + seed runbook on a local chain", () => {
  let anvil: ChildProcess;
  let store: ReturnType<typeof createStore>;
  let storeDir = "";
  let STORE = "";
  let accounts: SeedAccounts;
  let dep: Deployment;
  let ctx: SeedCtx;
  const pub = publicClientOf(net);

  beforeAll(async () => {
    anvil = spawn("anvil", ["--port", String(PORT), "--silent"], { stdio: "ignore" });
    for (let i = 0; i < 60; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 250)); } }
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-deploy-store-"));
    store = createStore({ dir: storeDir });
    await new Promise<void>((r) => store.listen(0, r));
    STORE = `http://127.0.0.1:${(store.address() as AddressInfo).port}`;
    accounts = await generateAccounts();
    const t = createTestClient({ chain: chainOf(net), mode: "anvil", transport: http(net.rpc) });
    for (const a of Object.values(accounts)) await t.setBalance({ address: a.evm as Address, value: parseEther("100") }); // stands in for the faucet
  }, 120_000);

  afterAll(() => {
    anvil?.kill();
    store?.close();
    if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true });
  });

  it("deploys all contracts, records them, and refuses to claim a real verifier locally", async () => {
    const saved = path.join(path.dirname(OUT_DIR), "..", "deploy", "deployments", "local.json");
    dep = await deployContracts(net, pub, accounts.deployer.mnemonic);
    expect(dep.verifierKind).toBe("always-true-TEST-ONLY");
    expect(dep.tokenKind).toBe("mock-local");
    for (const a of [dep.registry, dep.anchor, dep.verifier, dep.token]) expect(await pub.getCode({ address: a })).not.toBe("0x");
    expect(JSON.parse(fs.readFileSync(saved, "utf8")).registry).toBe(dep.registry);
    fs.rmSync(saved);
    ctx = { pub, net, accounts, dep, storeUrl: STORE };
  }, 120_000);

  it("registers Acme, the customer and the look-alike, idempotently", async () => {
    const r1 = await seedBusinesses(ctx);
    expect(r1.acme.txHash).toBeDefined();
    const r2 = await seedBusinesses(ctx);
    expect(r2.acme.txHash).toBeUndefined(); // second run does nothing
    const acme = await pub.readContract({ address: dep.registry, abi: (await import("../src/deploy")).artifact("BusinessRegistry", "BusinessRegistry").abi, functionName: "getBusiness", args: [r1.acme.account] }) as unknown as [{ name: string; payout: string }, boolean];
    expect(acme[0].name).toBe("Acme Supplies");
    expect(acme[0].payout.toLowerCase()).toBe(accounts.acme.payoutEvm!.toLowerCase());
    expect(acme[0].payout.toLowerCase()).not.toBe(accounts.acme.evm.toLowerCase());
  }, 180_000);

  it("the real agent pays the genuine invoice to Acme's payout and rejects the scam and tampered ones", async () => {
    await fundCustomerLocal(ctx, 1_000_000_000n);
    const genuine = await sendDemoInvoice(ctx, "genuine", "25.00");
    const scam = await sendDemoInvoice(ctx, "scam", "25.00");
    const tampered = await sendDemoInvoice(ctx, "tampered", "25.00");

    const customerWallet = await evmWallet(net, accounts.customer.mnemonic);
    const log = new MemoryLog();
    const agent = new Agent({
      publicClient: pub as never, walletClient: customerWallet, address: customerWallet.account!.address,
      keys: Agent.keysFromMnemonic(accounts.customer.mnemonic), chain: viemChainReader(pub as never, dep.registry, dep.anchor),
      anchor: dep.anchor, token: dep.token, log, state: new MemoryState(), blockChunk: 50n, allowedStoreOrigins: [STORE], fromBlock: BigInt(dep.blocks.anchor),
    });
    const erc20 = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }] as const;
    const bal = (a: string) => pub.readContract({ address: dep.token, abi: erc20, functionName: "balanceOf", args: [a as Address] }) as Promise<bigint>;
    const before = { payout: await bal(accounts.acme.payoutEvm!), scam: await bal(accounts.scammer.evm), acme: await bal(accounts.acme.evm), customer: await bal(accounts.customer.evm) };

    const s = await agent.runOnce();
    expect(s.paid).toBe(1);
    expect(s.rejected).toBe(2);
    const by = (k: string) => log.entries.find((e) => e.key === k)!;
    expect(by(genuine.key).action).toBe("PAY");
    expect(by(scam.key).action).toBe("REJECT");
    expect(by(tampered.key).action).toBe("REJECT");
    expect(by(scam.key).reasons.join(" ")).toMatch(/signature|recorded on chain/i);
    expect(by(tampered.key).reasons.join(" ")).toMatch(/changed since|differs/i);

    expect(await bal(accounts.acme.payoutEvm!)).toBe(before.payout + 25_000_000n);
    expect(await bal(accounts.acme.evm)).toBe(before.acme);
    expect(await bal(accounts.scammer.evm)).toBe(before.scam);
    expect(await bal(accounts.customer.evm)).toBe(before.customer - 25_000_000n);
  }, 240_000);

  it("patchReadme replaces only the marked block", () => {
    const readme = "intro\n<!-- ADDRESSES:START -->\nold\n<!-- ADDRESSES:END -->\noutro";
    expect(patchReadme(readme, "NEW")).toBe("intro\n<!-- ADDRESSES:START -->\nNEW\n<!-- ADDRESSES:END -->\noutro");
    expect(patchReadme("no markers", "NEW")).toBeNull();
  });

  it("the address list for the README contains no secrets and every address", () => {
    const md = renderAddresses({ ...net, explorer: "https://explore.qore.network" }, accounts, dep);
    for (const a of [dep.registry, dep.anchor, dep.verifier, accounts.deployer.evm, accounts.acme.evm, accounts.acme.payoutEvm!, accounts.customer.evm, accounts.scammer.evm]) expect(md).toContain(a);
    for (const a of Object.values(accounts)) expect(md).not.toContain(a.mnemonic.split(" ").slice(0, 3).join(" "));
    expect(md).toMatch(/LOCAL REHEARSAL ONLY/);
  });
});
