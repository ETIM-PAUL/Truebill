/**
 * The agent loop against REAL contracts on a local anvil chain (skipped if anvil or the forge artifacts are missing).
 * - BusinessRegistry / InvoiceAnchor / token are the real compiled contracts; the PQC verifier is the test-only
 *   AlwaysTrueVerifier because anvil has no precompile. The agent's off-chain checks still verify real ML-DSA-87 signatures.
 * - Envelopes are real: sealed by the supplier, stored in the real truebill-store, fetched and opened by the agent.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bytesToHex, createPublicClient, createTestClient, createWalletClient, defineChain, http, keccak256, stringToBytes, type Address, type Hex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { deriveBusinessKeys, generateBusinessMnemonic, newNonce, putEnvelope, sealInvoice, invoiceHash, type Invoice } from "truebill-envelope";
import { viemChainReader } from "truebill-verify/viem";
import { createStore } from "../../packages/truebill-store/src/index";
import { Agent } from "../src/agent";
import { MemoryLog } from "../src/log";
import { MemoryState } from "../src/state";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(here, "../../contracts/out");
const art = (file: string, name: string) => {
  const j = JSON.parse(fs.readFileSync(path.join(OUT, file, `${name}.json`), "utf8"));
  return { abi: j.abi, bytecode: j.bytecode.object as Hex };
};
const have = (() => {
  try { execSync("anvil --version", { stdio: "ignore" }); } catch { return false; }
  return ["BusinessRegistry.sol/BusinessRegistry", "InvoiceAnchor.sol/InvoiceAnchor", "MockTokens.sol/MockERC20", "AlwaysTrueVerifier.sol/AlwaysTrueVerifier"].every((p) => fs.existsSync(path.join(OUT, `${p.split("/")[0]}/${p.split("/")[1]}.json`)));
})();

const PORT = 18545;
const RPC = `http://127.0.0.1:${PORT}`;
const chain = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const MNEMONIC = "test test test test test test test test test test test junk";
const acct = (i: number) => mnemonicToAccount(MNEMONIC, { addressIndex: i });
const U = (n: number) => BigInt(Math.round(n * 1e6)); // fUSD micro-units

describe.skipIf(!have)("agent loop on a real chain", () => {
  let anvil: ChildProcess;
  let store: ReturnType<typeof createStore>;
  let storeDir = "";
  let STORE = "";
  const pub = createPublicClient({ chain, transport: http(RPC) });
  const test = createTestClient({ chain, mode: "anvil", transport: http(RPC) });
  const wallet = (i: number) => createWalletClient({ account: acct(i), chain, transport: http(RPC) });

  const deployer = acct(0), acme = acct(1), agentAcct = acct(2), scammer = acct(3), acmeNewPayout = acct(4), acmeOldPayout = acct(5);
  const acmeKeys = deriveBusinessKeys(generateBusinessMnemonic());
  const scamKeys = deriveBusinessKeys(generateBusinessMnemonic());
  const agentMnemonic = generateBusinessMnemonic();
  const agentKeys = deriveBusinessKeys(agentMnemonic);
  let registry: Address, anchor: Address, token: Address;
  let registryAbi: any, anchorAbi: any, tokenAbi: any;
  let log: MemoryLog;
  let agent: Agent;

  const send = async (i: number, address: Address, abi: any, functionName: string, args: unknown[]) => {
    const hash = await wallet(i).writeContract({ address, abi, functionName, args } as never);
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`${functionName} reverted`);
    return hash;
  };
  const bal = (who: Address) => pub.readContract({ address: token, abi: tokenAbi, functionName: "balanceOf", args: [who] }) as Promise<bigint>;
  const deploy = async (file: string, name: string, args: unknown[] = []) => {
    const a = art(`${file}.sol`, name);
    const hash = await wallet(0).deployContract({ abi: a.abi, bytecode: a.bytecode, args } as never);
    return { address: (await pub.waitForTransactionReceipt({ hash })).contractAddress as Address, abi: a.abi };
  };
  const register = (i: number, name: string, keys: typeof acmeKeys, payout: Address) =>
    send(i, registry, registryAbi, "register", [name, bytesToHex(keys.signing.publicKey), bytesToHex(keys.seal.mlkemPublicKey), payout, bytesToHex(new Uint8Array(4627))]);

  let counter = 0;
  const invoice = (issuer: Address, total: string, over: Partial<Invoice> = {}): Invoice => ({
    version: "truebill/1", invoiceId: `INV-${++counter}`, issuer, customer: agentAcct.address,
    issuedAt: "2026-11-26T10:00:00Z", dueAt: "2026-12-30T23:59:59Z", currency: "fUSD",
    lines: [{ description: "Services", qty: 1, unitPrice: total }], total, nonce: newNonce(), ...over,
  });
  /** What a supplier does: seal, upload, anchor. `hashOf` lets a test anchor a different hash (tampering). */
  const supplierSend = async (signerIdx: number, signKeys: typeof acmeKeys, inv: Invoice, o: { sealTo?: Uint8Array[]; anchorHashOf?: Invoice; uri?: string; amount?: bigint } = {}) => {
    const sealed = sealInvoice({ invoice: inv, issuerSigningKey: signKeys.signing.secretKey, recipients: (o.sealTo ?? [agentKeys.seal.mlkemPublicKey]).map((k) => ({ mlkemPublicKey: k })) });
    const uri = o.uri ?? (await putEnvelope(STORE, sealed.envelope));
    const hash = o.anchorHashOf ? invoiceHash(o.anchorHashOf) : sealed.invoiceHash;
    await send(signerIdx, anchor, anchorAbi, "anchor", [keccak256(stringToBytes(inv.invoiceId)), agentAcct.address, bytesToHex(hash), o.amount ?? U(Number(inv.total)), uri, bytesToHex(sealed.signature)]);
    return keccak256(`0x${(wallet(signerIdx).account!.address).slice(2).padStart(64, "0")}${keccak256(stringToBytes(inv.invoiceId)).slice(2)}` as Hex);
  };
  const entriesFor = (invoiceId: string) => log.entries.filter((e) => e.invoiceId === invoiceId);
  const entriesForKey = (key: Hex) => log.entries.filter((e) => e.key === key);

  beforeAll(async () => {
    anvil = spawn("anvil", ["--port", String(PORT), "--silent"], { stdio: "ignore" });
    for (let i = 0; i < 60; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 250)); } }

    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-agent-store-"));
    store = createStore({ dir: storeDir });
    await new Promise<void>((r) => store.listen(0, r));
    STORE = `http://127.0.0.1:${(store.address() as AddressInfo).port}`;

    const verifier = await deploy("AlwaysTrueVerifier", "AlwaysTrueVerifier");
    const reg = await deploy("BusinessRegistry", "BusinessRegistry", [verifier.address, deployer.address]);
    const tok = await deploy("MockTokens", "MockERC20");
    const anc = await deploy("InvoiceAnchor", "InvoiceAnchor", [reg.address, verifier.address, tok.address]);
    registry = reg.address; registryAbi = reg.abi; token = tok.address; tokenAbi = tok.abi; anchor = anc.address; anchorAbi = anc.abi;

    await register(1, "Acme Supplies", acmeKeys, acmeOldPayout.address);
    await register(3, "Acme Supplies", scamKeys, scammer.address); // a look-alike with the same display name
    await send(0, token, tokenAbi, "mint", [agentAcct.address, U(1000)]);

    log = new MemoryLog();
    agent = new Agent({
      publicClient: pub as never, walletClient: wallet(2), address: agentAcct.address, keys: Agent.keysFromMnemonic(agentMnemonic),
      chain: viemChainReader(pub as never, registry, anchor), anchor, token, log, state: new MemoryState(), blockChunk: 50n,
    });
  }, 120_000);

  afterAll(() => {
    anvil?.kill();
    store?.close();
    if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true });
  });

  it("pays a valid invoice unattended, only to the registry payout, exactly once", async () => {
    const inv = invoice(acme.address, "100");
    const before = { payout: await bal(acmeOldPayout.address), agent: await bal(agentAcct.address), acme: await bal(acme.address) };
    const key = await supplierSend(1, acmeKeys, inv);

    const s = await agent.runOnce();
    expect(s.paid).toBe(1);
    expect(await bal(acmeOldPayout.address)).toBe(before.payout + U(100));
    expect(await bal(agentAcct.address)).toBe(before.agent - U(100));
    expect(await bal(acme.address)).toBe(before.acme); // the issuer's own address received nothing
    const rec = await pub.readContract({ address: anchor, abi: anchorAbi, functionName: "getInvoice", args: [key] }) as { paidVia: number };
    expect(rec.paidVia).toBe(1);

    const e = entriesFor(inv.invoiceId);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ action: "PAY", issuerName: "Acme Supplies", total: "100" });
    expect(e[0]!.txHash).toMatch(/^0x[0-9a-f]{64}$/);

    const again = await agent.runOnce(); // idempotent
    expect(again.paid).toBe(0);
    expect(await bal(acmeOldPayout.address)).toBe(before.payout + U(100));
    expect(entriesFor(inv.invoiceId)).toHaveLength(1);
  }, 120_000);

  it("rejects an impersonator (claims Acme, signed by another key) and moves no money", async () => {
    const inv = invoice(acme.address, "250"); // claims issuer = Acme's address
    const before = { agent: await bal(agentAcct.address), scam: await bal(scammer.address), payout: await bal(acmeOldPayout.address) };
    await supplierSend(3, scamKeys, inv); // anchored by the scammer under the scammer's own address
    await agent.runOnce();
    const e = entriesFor(inv.invoiceId);
    expect(e[0]).toMatchObject({ action: "REJECT" });
    expect(e[0]!.reasons.join(" ")).toMatch(/signature|recorded on chain/i);
    expect(await bal(agentAcct.address)).toBe(before.agent);
    expect(await bal(scammer.address)).toBe(before.scam);
    expect(await bal(acmeOldPayout.address)).toBe(before.payout);
  }, 120_000);

  it("rejects an invoice that differs from what the supplier anchored (tampered)", async () => {
    const real = invoice(acme.address, "50");
    const fake = { ...real, total: "5000", lines: [{ description: "Services", qty: 1, unitPrice: "5000" }] };
    const before = await bal(agentAcct.address);
    await supplierSend(1, acmeKeys, fake, { anchorHashOf: real, amount: U(50) });
    await agent.runOnce();
    const e = entriesFor(real.invoiceId);
    expect(e[0]).toMatchObject({ action: "REJECT" });
    expect(e[0]!.reasons.join(" ")).toMatch(/changed since|differs/i);
    expect(await bal(agentAcct.address)).toBe(before);
  }, 120_000);

  it("holds while a payout change is pending, then pays the NEW payout once it is final", async () => {
    await send(1, registry, registryAbi, "requestPayoutChange", [acmeNewPayout.address, bytesToHex(new Uint8Array(4627))]);
    const inv = invoice(acme.address, "20");
    const key = await supplierSend(1, acmeKeys, inv);
    const before = { oldP: await bal(acmeOldPayout.address), newP: await bal(acmeNewPayout.address), agent: await bal(agentAcct.address) };

    const s = await agent.runOnce();
    expect(s.held).toBeGreaterThanOrEqual(1);
    expect(entriesFor(inv.invoiceId)[0]).toMatchObject({ action: "HOLD" });
    expect(entriesFor(inv.invoiceId)[0]!.reasons.join(" ")).toMatch(/pending change/i);
    expect(await bal(agentAcct.address)).toBe(before.agent);

    await agent.runOnce(); // nothing changed: the same HOLD is not logged again
    expect(entriesFor(inv.invoiceId)).toHaveLength(1);

    await test.increaseTime({ seconds: 72 * 3600 + 5 });
    await test.mine({ blocks: 1 });
    await send(0, registry, registryAbi, "finalizePayoutChange", [acme.address]);
    await agent.runOnce();

    expect(await bal(acmeNewPayout.address)).toBe(before.newP + U(20));
    expect(await bal(acmeOldPayout.address)).toBe(before.oldP);
    expect(entriesFor(inv.invoiceId).map((e) => e.action)).toEqual(["HOLD", "PAY"]);
    expect(((await pub.readContract({ address: anchor, abi: anchorAbi, functionName: "getInvoice", args: [key] })) as { paidVia: number }).paidVia).toBe(1);
  }, 180_000);

  it("holds when the balance is too low, then pays after funding", async () => {
    const inv = invoice(acme.address, "5000");
    await supplierSend(1, acmeKeys, inv);
    await agent.runOnce();
    const held = entriesFor(inv.invoiceId)[0]!;
    expect(held.action).toBe("HOLD");
    expect(held.reasons.join(" ")).toMatch(/insufficient balance/);
    await send(0, token, tokenAbi, "mint", [agentAcct.address, U(10_000)]);
    const before = await bal(acmeNewPayout.address);
    await agent.runOnce();
    expect(await bal(acmeNewPayout.address)).toBe(before + U(5000));
    expect(entriesFor(inv.invoiceId).map((e) => e.action)).toEqual(["HOLD", "PAY"]);
  }, 180_000);

  it("skips an envelope sealed to someone else, and holds when the store has no such envelope", async () => {
    const other = invoice(acme.address, "10");
    const before = await bal(agentAcct.address);
    const otherKey = await supplierSend(1, acmeKeys, other, { sealTo: [scamKeys.seal.mlkemPublicKey] });
    const missing = invoice(acme.address, "10");
    const missingKey = await supplierSend(1, acmeKeys, missing, { uri: `${STORE}/e/${"ab".repeat(32)}` });
    await agent.runOnce();
    expect(entriesForKey(otherKey)[0]).toMatchObject({ action: "SKIP" });
    expect(entriesForKey(missingKey)[0]).toMatchObject({ action: "HOLD" });
    expect(await bal(agentAcct.address)).toBe(before);
  }, 120_000);

  it("dry run decides and logs but never pays", async () => {
    const dryLog = new MemoryLog();
    const dry = new Agent({
      publicClient: pub as never, walletClient: wallet(2), address: agentAcct.address, keys: Agent.keysFromMnemonic(agentMnemonic),
      chain: viemChainReader(pub as never, registry, anchor), anchor, token, log: dryLog, state: new MemoryState(), blockChunk: 50n, dryRun: true,
      fromBlock: (await pub.getBlockNumber()),
    });
    const inv = invoice(acme.address, "15");
    await supplierSend(1, acmeKeys, inv);
    const before = await bal(agentAcct.address);
    await dry.runOnce();
    const e = dryLog.entries.find((x) => x.invoiceId === inv.invoiceId)!;
    expect(e).toMatchObject({ action: "PAY", dryRun: true });
    expect(e.txHash).toBeUndefined();
    expect(await bal(agentAcct.address)).toBe(before);
    await agent.runOnce(); // clean up: the real agent pays it
  }, 120_000);
});
