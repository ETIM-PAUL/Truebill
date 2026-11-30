/**
 * Screen 5 (payout settings + timelock) end-to-end, in real headless Chrome.
 * Fake chain for registry reads; mock wallet records transactions. Signatures are checked for real:
 * locally and by the LIVE testnet pqcVerify precompile.
 */
import { mldsa87 } from "@qorechain/pqc";
import { chromium, type Page } from "playwright-core";
import { build, preview } from "vite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bytesToHex, decodeFunctionData, encodeFunctionData, encodeFunctionResult, hexToBytes, type Hex } from "viem";
import { deriveBusinessKeys, generateBusinessMnemonic } from "truebill-envelope";
import { businessRegistryAbi } from "../src/abi/businessRegistry";
import { cancelPayoutDigest, requestPayoutDigest } from "../src/lib/binding";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = "0x5555555555555555555555555555555555555555" as const;
const ACCOUNT = "0x1111111111111111111111111111111111111111" as const; // connected wallet, the business
const OTHER_BIZ = "0x7777777777777777777777777777777777777777" as const; // business managed from a different wallet
const PAYOUT = "0x3333333333333333333333333333333333333333" as const;
const NEW_PAYOUT = "0x4444444444444444444444444444444444444444" as const;
const RPC = "https://evm-testnet.qore.host";
const PRECOMPILE = "0x0000000000000000000000000000000000000a01";
const ZERO = "0x0000000000000000000000000000000000000000" as const;

let failures = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`); if (!ok) failures++; };
async function rpc(method: string, params: unknown[] = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await r.json()) as { result?: Hex; error?: { message: string } };
}

const phrase = generateBusinessMnemonic();
const keys = deriveBusinessKeys(phrase);
const wrongKeys = deriveBusinessKeys(generateBusinessMnemonic());

interface Biz { keys: typeof keys; pendingTo: `0x${string}`; effectiveAt: bigint }
const world: Record<string, Biz> = {
  [ACCOUNT]: { keys, pendingTo: ZERO, effectiveAt: 0n },
  [OTHER_BIZ]: { keys, pendingTo: NEW_PAYOUT, effectiveAt: BigInt(Math.floor(Date.now() / 1000) + 50 * 3600) },
};
const NONCE = 5n;

process.env.VITE_BUSINESS_REGISTRY = REGISTRY;
await build({ root, logLevel: "error", build: { outDir: "dist-e2e-payout", emptyOutDir: true } });
const server = await preview({ root, build: { outDir: "dist-e2e-payout" }, preview: { port: 4184, strictPort: true } });
const URL = "http://localhost:4184/";

const chrome = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p): p is string => !!p && fs.existsSync(p));
if (!chrome) throw new Error("Chrome not found; set CHROME_PATH");
const browser = await chromium.launch({ executablePath: chrome, headless: true });

const mockWallet = `(() => {
  const listeners = {}; window.__sent = [];
  window.ethereum = { isMetaMask: true,
    request: async ({ method, params }) => {
      switch (method) {
        case 'eth_requestAccounts': case 'eth_accounts': return ['${ACCOUNT}'];
        case 'eth_chainId': return '0x2648';
        case 'net_version': return '9800';
        case 'wallet_switchEthereumChain': return null;
        case 'wallet_getPermissions': case 'wallet_requestPermissions': return [{ parentCapability: 'eth_accounts' }];
        case 'eth_sendTransaction': window.__sent.push(params[0]); return '0x' + (window.__sent.length.toString(16).padStart(2,'0')).repeat(32);
        default: throw Object.assign(new Error('mock wallet: unsupported ' + method), { code: 4200 });
      } },
    on: (e, f) => { (listeners[e] ||= []).push(f); },
    removeListener: (e, f) => { listeners[e] = (listeners[e] || []).filter((x) => x !== f); },
  };
})();`;

const bizResult = (who: string) => {
  const w = world[who];
  const empty = { name: "", mldsaPubKey: "0x", mlkemPubKey: "0x", payout: ZERO, pendingPayout: ZERO, effectiveAt: 0n, registeredAt: 0n, verifiedLevel: 0 } as const;
  if (!w) return [empty, false, false, false] as const;
  return [{ ...empty, name: "Acme Supplies", mldsaPubKey: bytesToHex(w.keys.signing.publicKey), mlkemPubKey: bytesToHex(w.keys.seal.mlkemPublicKey), payout: PAYOUT, pendingPayout: w.pendingTo, effectiveAt: w.effectiveAt, registeredAt: 1n }, true, false, w.effectiveAt !== 0n] as const;
};

async function newPage() {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.addInitScript(mockWallet);
  const errors: string[] = [];
  const requests: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|favicon|403|404|aborted/.test(m.text())) errors.push(m.text()); });
  page.on("request", (r) => requests.push(r.url() + " " + (r.postData() ?? "")));
  await page.route(RPC, async (route) => {
    const body = route.request().postDataJSON() as { id: number; method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[];
    const handle = async (req: { id: number; method: string; params: unknown[] }) => {
      const ok = (result: unknown) => ({ jsonrpc: "2.0", id: req.id, result });
      if (req.method === "eth_call") {
        const call = req.params[0] as { to: string; data: Hex };
        if (call.to?.toLowerCase() === REGISTRY) {
          const { functionName, args } = decodeFunctionData({ abi: businessRegistryAbi, data: call.data });
          if (functionName === "getBusiness") return ok(encodeFunctionResult({ abi: businessRegistryAbi, functionName, result: bizResult(args![0] as string) }));
          if (functionName === "nonces") return ok(encodeFunctionResult({ abi: businessRegistryAbi, functionName, result: NONCE }));
          if (functionName === "requestPayoutDigest") return ok(encodeFunctionResult({ abi: businessRegistryAbi, functionName, result: requestPayoutDigest({ chainId: 9800, registry: REGISTRY, account: args![0] as `0x${string}`, newPayout: args![1] as `0x${string}`, nonce: args![2] as bigint }) }));
          if (functionName === "cancelPayoutDigest") return ok(encodeFunctionResult({ abi: businessRegistryAbi, functionName, result: cancelPayoutDigest({ chainId: 9800, registry: REGISTRY, account: args![0] as `0x${string}`, nonce: args![1] as bigint }) }));
        }
      }
      if (req.method === "eth_getTransactionByHash") return ok({ hash: req.params[0], blockHash: "0x" + "cd".repeat(32), blockNumber: "0x30", transactionIndex: "0x0", from: ACCOUNT, to: REGISTRY, input: "0x", nonce: "0x0", gas: "0x3d0900", gasPrice: "0x1", maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1", value: "0x0", type: "0x2", chainId: "0x2648", accessList: [], v: "0x0", r: "0x1", s: "0x1", yParity: "0x0" });
      if (req.method === "eth_getTransactionReceipt") return ok({ transactionHash: req.params[0], transactionIndex: "0x0", blockHash: "0x" + "cd".repeat(32), blockNumber: "0x30", from: ACCOUNT, to: REGISTRY, cumulativeGasUsed: "0x3d0900", gasUsed: "0x3d0900", contractAddress: null, logs: [], logsBloom: "0x" + "00".repeat(256), status: "0x1", effectiveGasPrice: "0x1", type: "0x2" });
      const live = await rpc(req.method, req.params as unknown[]);
      return { jsonrpc: "2.0", id: req.id, ...(live.error ? { error: live.error } : { result: live.result }) };
    };
    const out = Array.isArray(body) ? await Promise.all(body.map(handle)) : await handle(body);
    await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(out) });
  });
  await page.goto(URL + "#/payout");
  const connectBtn = page.getByRole("button", { name: /connect wallet/i }).first();
  const connected = page.getByText(/0x11…1111/);
  await Promise.race([connectBtn.waitFor({ timeout: 15000 }).catch(() => {}), connected.waitFor({ timeout: 15000 }).catch(() => {})]);
  if (await connectBtn.isVisible().catch(() => false)) { await connectBtn.click(); await page.getByText(/browser wallet|metamask/i).first().click(); }
  await connected.first().waitFor({ timeout: 15000 });
  await page.getByRole("button", { name: "Payout" }).click();
  return { page, errors, requests };
}

const sentTxs = (page: Page) => page.evaluate(() => (window as unknown as { __sent: { to: string; from: string; data: Hex }[] }).__sent);
async function livePqc(pk: Uint8Array, sig: Hex, digest: Hex) {
  const data = (s: Hex) => encodeFunctionData({ abi: [{ type: "function", name: "pqcVerify", stateMutability: "view", inputs: [{ type: "bytes" }, { type: "bytes" }, { type: "bytes" }], outputs: [{ type: "bool" }] }], args: [bytesToHex(pk), s, digest] });
  const good = await rpc("eth_call", [{ to: PRECOMPILE, data: data(sig) }, "latest"]);
  const tampered = ("0x" + (parseInt(sig.slice(2, 4), 16) ^ 1).toString(16).padStart(2, "0") + sig.slice(4)) as Hex;
  const bad = await rpc("eth_call", [{ to: PRECOMPILE, data: data(tampered) }, "latest"]);
  return { accepts: BigInt(good.result ?? "0x0") === 1n, rejects: BigInt(bad.result ?? "0x1") === 0n };
}

try {
  // ------------------------------------------------ request a change (no pending)
  {
    const { page, errors, requests } = await newPage();
    await page.getByTestId("current-payout").waitFor({ timeout: 15000 });
    check("shows the current payout address", (await page.getByTestId("current-payout").innerText()).toLowerCase() === PAYOUT);
    const reqBtn = page.getByRole("button", { name: /sign and request change/i });
    check("request is disabled before unlocking", await reqBtn.isDisabled());

    await page.fill("#po-phrase", bytesToHex(wrongKeys.seal.seed).slice(0, 10)); // garbage
    await page.getByText(/not a valid 24-word phrase/).waitFor();
    check("a malformed phrase is rejected", true);

    await page.fill("#po-phrase", phrase);
    await page.waitForFunction(() => document.querySelectorAll(".step .num.done").length >= 2, null, { timeout: 15000 });
    await page.fill("#newpayout", PAYOUT);
    await page.getByText("That is already your payout address.").first().waitFor();
    check("the current address is refused as a new payout", await reqBtn.isDisabled());
    await page.fill("#newpayout", NEW_PAYOUT);
    check("still disabled until the 72-hour acknowledgement is ticked", await reqBtn.isDisabled());
    await page.getByRole("checkbox").check();
    await reqBtn.click();
    await page.waitForFunction(() => (window as unknown as { __sent: unknown[] }).__sent.length >= 1, null, { timeout: 60000 });
    const sent = (await sentTxs(page))[0]!;
    check("transaction goes to the registry from the business account", sent.to.toLowerCase() === REGISTRY && sent.from.toLowerCase() === ACCOUNT);
    const dec = decodeFunctionData({ abi: businessRegistryAbi, data: sent.data });
    check("calls requestPayoutChange(newPayout, sig)", dec.functionName === "requestPayoutChange" && (dec.args![0] as string).toLowerCase() === NEW_PAYOUT);
    const sig = dec.args![1] as Hex;
    const digest = requestPayoutDigest({ chainId: 9800, registry: REGISTRY, account: ACCOUNT, newPayout: NEW_PAYOUT, nonce: NONCE });
    check("signature is 4627 bytes and verifies locally over the request digest", hexToBytes(sig).length === 4627 && mldsa87.verify(keys.signing.publicKey, hexToBytes(digest), hexToBytes(sig)));
    const live = await livePqc(keys.signing.publicKey, sig, digest);
    check("LIVE testnet pqcVerify accepts the request signature", live.accepts);
    check("LIVE testnet pqcVerify rejects a tampered copy", live.rejects);
    const sigAsCancel = mldsa87.verify(keys.signing.publicKey, hexToBytes(cancelPayoutDigest({ chainId: 9800, registry: REGISTRY, account: ACCOUNT, nonce: NONCE })), hexToBytes(sig));
    check("a request signature is useless as a cancel signature (domain separation)", !sigAsCancel);
    await page.getByText(/Payout change requested/).waitFor({ timeout: 30000 });
    check("success message shown", true);
    check("no secrets in any network request", !requests.some((b) => b.toLowerCase().includes(phrase.toLowerCase()) || b.toLowerCase().includes(bytesToHex(keys.signing.secretKey).slice(2, 66))));
    check("no console or page errors", errors.length === 0, errors.join(" | "));
    await page.context().close();
  }

  // ------------------------------------------ pending: countdown, red, cancel
  {
    world[ACCOUNT] = { keys, pendingTo: NEW_PAYOUT, effectiveAt: BigInt(Math.floor(Date.now() / 1000) + 72 * 3600 - 30) };
    const { page } = await newPage();
    await page.getByTestId("pending").waitFor({ timeout: 15000 });
    const cd = await page.getByTestId("countdown").innerText();
    check("pending change shows a ~72h countdown", /Takes effect in 2d 23h/.test(cd), cd);
    check("pending change says customers cannot pay", (await page.getByText(/customers cannot pay your invoices/).count()) === 1);
    check("no request form while one is pending", (await page.locator("#newpayout").count()) === 0);
    check("Apply is not offered before the delay", (await page.getByRole("button", { name: /apply change/i }).count()) === 0);
    const cancelBtn = page.getByRole("button", { name: /cancel this change/i });
    check("cancel is disabled until the key is unlocked", await cancelBtn.isDisabled());
    await page.fill("#po-phrase", phrase);
    await page.waitForFunction(() => !(document.querySelector('.verdict button.secondary') as HTMLButtonElement | null)?.disabled, null, { timeout: 15000 });
    await cancelBtn.click();
    await page.waitForFunction(() => (window as unknown as { __sent: unknown[] }).__sent.length >= 1, null, { timeout: 60000 });
    const sent = (await sentTxs(page))[0]!;
    const dec = decodeFunctionData({ abi: businessRegistryAbi, data: sent.data });
    check("calls cancelPayoutChange(account, sig)", dec.functionName === "cancelPayoutChange" && (dec.args![0] as string).toLowerCase() === ACCOUNT);
    const sig = dec.args![1] as Hex;
    const digest = cancelPayoutDigest({ chainId: 9800, registry: REGISTRY, account: ACCOUNT, nonce: NONCE });
    check("cancel signature verifies locally", mldsa87.verify(keys.signing.publicKey, hexToBytes(digest), hexToBytes(sig)));
    const live = await livePqc(keys.signing.publicKey, sig, digest);
    check("LIVE testnet pqcVerify accepts the cancel signature, rejects tampered", live.accepts && live.rejects);
    await page.context().close();
  }

  // ----------------------------------------------------- delay over: apply
  {
    world[ACCOUNT] = { keys, pendingTo: NEW_PAYOUT, effectiveAt: BigInt(Math.floor(Date.now() / 1000) - 10) };
    const { page } = await newPage();
    await page.getByText("Ready to apply").waitFor({ timeout: 15000 });
    const apply = page.getByRole("button", { name: /apply change/i });
    check("after the delay, Apply is offered WITHOUT needing the signing key", await apply.isEnabled());
    await apply.click();
    await page.waitForFunction(() => (window as unknown as { __sent: unknown[] }).__sent.length >= 1, null, { timeout: 60000 });
    const dec = decodeFunctionData({ abi: businessRegistryAbi, data: (await sentTxs(page))[0]!.data });
    check("calls finalizePayoutChange(account)", dec.functionName === "finalizePayoutChange" && (dec.args![0] as string).toLowerCase() === ACCOUNT);
    await page.context().close();
  }

  // ------------------------- compromised wallet: cancel the owner's change from another wallet
  {
    world[ACCOUNT] = undefined as never; delete world[ACCOUNT]; // the connected wallet is NOT a business
    const { page } = await newPage();
    await page.fill("#po-phrase", phrase);
    await page.locator("details summary").click();
    await page.fill("#po-target", OTHER_BIZ);
    await page.getByTestId("pending").waitFor({ timeout: 15000 });
    check("a clean wallet can load the business account it is protecting", true);
    check("requesting from the wrong wallet is not offered", (await page.getByText(/must come from the business account itself/).count()) === 1);
    const cancelBtn = page.getByRole("button", { name: /cancel this change/i });
    await page.waitForFunction(() => !(document.querySelector('.verdict button.secondary') as HTMLButtonElement | null)?.disabled, null, { timeout: 15000 });
    await cancelBtn.click();
    await page.waitForFunction(() => (window as unknown as { __sent: unknown[] }).__sent.length >= 1, null, { timeout: 60000 });
    const sent = (await sentTxs(page))[0]!;
    const dec = decodeFunctionData({ abi: businessRegistryAbi, data: sent.data });
    check("relayed cancel names the business account, sent from the clean wallet", dec.functionName === "cancelPayoutChange" && (dec.args![0] as string).toLowerCase() === OTHER_BIZ && sent.from.toLowerCase() === ACCOUNT);
    await page.context().close();
  }
} catch (e) {
  console.error("E2E crashed:", e);
  failures++;
} finally {
  await browser.close();
  server.httpServer.close();
  fs.rmSync(path.join(root, "dist-e2e-payout"), { recursive: true, force: true });
}
console.log(failures ? `\nE2E: ${failures} FAILED` : "\nE2E: ALL PASSED");
process.exit(failures ? 1 : 0);
