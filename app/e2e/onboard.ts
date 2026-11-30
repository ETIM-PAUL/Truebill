/**
 * Screen 1 end-to-end, in real headless Chrome.
 *  - A mock EIP-1193 wallet stands in for QoreX (it records the transaction it is asked to send).
 *  - A fake BusinessRegistry answers the app's reads (JSON-RPC intercepted in the browser).
 *  - Everything about the SIGNATURE is checked for real: locally, and by the LIVE testnet pqcVerify precompile.
 * Not covered here (needs a funded account + deployment): a mined transaction.
 */
import { mldsa87 } from "@qorechain/pqc";
import { chromium, type Page } from "playwright-core";
import { build, preview } from "vite";
import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, hexToBytes, bytesToHex, type Hex } from "viem";
import { deriveBusinessKeys } from "truebill-envelope";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { businessRegistryAbi } from "../src/abi/businessRegistry";
import { registerDigest } from "../src/lib/binding";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = "0x5555555555555555555555555555555555555555" as const;
const ACCOUNT = "0x1111111111111111111111111111111111111111" as const;
const RPC = "https://evm-testnet.qore.host";
const PRECOMPILE = "0x0000000000000000000000000000000000000a01";

let failures = 0;
const check = (name: string, ok: boolean, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
  if (!ok) failures++;
};

async function rpc(method: string, params: unknown[] = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await r.json()) as { result?: Hex; error?: { message: string } };
}

process.env.VITE_BUSINESS_REGISTRY = REGISTRY;
await build({ root, logLevel: "error", build: { outDir: "dist-e2e", emptyOutDir: true } });
const server = await preview({ root, build: { outDir: "dist-e2e" }, preview: { port: 4181, strictPort: true } });

const chromeCandidates = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter((p): p is string => !!p && fs.existsSync(p));
if (!chromeCandidates.length) throw new Error("Chrome not found; set CHROME_PATH");
const browser = await chromium.launch({ executablePath: chromeCandidates[0], headless: true });

function mockWalletScript(chainIdHex: string, account: string) {
  return `
    (() => {
      const listeners = {};
      window.__sent = null;
      const provider = {
        isMetaMask: true,
        request: async ({ method, params }) => {
          switch (method) {
            case 'eth_requestAccounts': case 'eth_accounts': return ['${account}'];
            case 'eth_chainId': return '${chainIdHex}';
            case 'net_version': return String(parseInt('${chainIdHex}', 16));
            case 'wallet_switchEthereumChain': return null;
            case 'wallet_getPermissions': return [{ parentCapability: 'eth_accounts' }];
            case 'wallet_requestPermissions': return [{ parentCapability: 'eth_accounts' }];
            case 'eth_sendTransaction': window.__sent = params[0]; return '0x' + 'ab'.repeat(32);
            default: throw Object.assign(new Error('mock wallet: unsupported ' + method), { code: 4200 });
          }
        },
        on: (e, f) => { (listeners[e] ||= []).push(f); },
        removeListener: (e, f) => { listeners[e] = (listeners[e] || []).filter((x) => x !== f); },
      };
      window.ethereum = provider;
    })();`;
}

async function newPage(chainIdHex = "0x2648", withWallet = true) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  if (withWallet) await page.addInitScript(mockWalletScript(chainIdHex, ACCOUNT));
  const errors: string[] = [];
  const requestBodies: string[] = [];
  page.on("pageerror", (e) => { errors.push(String(e)); if (process.env.E2E_DEBUG) console.log("pageerror:", String(e).slice(0, 400)); });
  page.on("console", (m) => { if (process.env.E2E_DEBUG) console.log("console:", m.type(), m.text().slice(0, 300)); if (m.type() === "error" && !/Failed to load resource|favicon|403|404/.test(m.text())) errors.push(m.text()); });
  page.on("request", (r) => { requestBodies.push(r.url() + " " + (r.postData() ?? "")); });
  return { page, errors, requestBodies };
}

/** Fake chain state for the registry; everything else is forwarded to the live testnet. */
function installFakeChain(page: Page, state: { registered: null | { args: readonly unknown[] } }) {
  return page.route(RPC, async (route) => {
    const body = route.request().postDataJSON() as { id: number; method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[];
    const handle = async (req: { id: number; method: string; params: unknown[] }) => {
      const ok = (result: unknown) => ({ jsonrpc: "2.0", id: req.id, result });
      if (process.env.E2E_DEBUG && state.registered) console.log("rpc:", req.method);
      if (req.method === "eth_call") {
        const call = req.params[0] as { to: string; data: Hex };
        if (call.to?.toLowerCase() === REGISTRY) {
          const { functionName, args } = decodeFunctionData({ abi: businessRegistryAbi, data: call.data });
          if (functionName === "nonces") return ok(encodeFunctionResult({ abi: businessRegistryAbi, functionName, result: 0n }));
          if (functionName === "registerDigest") {
            const [account, name, kem, payout, nonce] = args as [`0x${string}`, string, Hex, `0x${string}`, bigint];
            return ok(encodeFunctionResult({ abi: businessRegistryAbi, functionName, result: registerDigest({ chainId: 9800, registry: REGISTRY, account, name, mlkemPublicKey: hexToBytes(kem), payout, nonce }) }));
          }
          if (functionName === "getBusiness") {
            const empty = { name: "", mldsaPubKey: "0x", mlkemPubKey: "0x", payout: "0x0000000000000000000000000000000000000000", pendingPayout: "0x0000000000000000000000000000000000000000", effectiveAt: 0n, registeredAt: 0n, verifiedLevel: 0 } as const;
            const r = state.registered;
            const business = r ? { ...empty, name: r.args[0] as string, mldsaPubKey: r.args[1] as Hex, mlkemPubKey: r.args[2] as Hex, payout: r.args[3] as `0x${string}`, registeredAt: 1n } : empty;
            return ok(encodeFunctionResult({ abi: businessRegistryAbi, functionName, result: [business, !!r, false, false] }));
          }
        }
      }
      if (req.method === "eth_getTransactionByHash" && state.registered) {
        return ok({ hash: req.params[0], blockHash: "0x" + "cd".repeat(32), blockNumber: "0x10", transactionIndex: "0x0", from: ACCOUNT, to: REGISTRY, input: "0x", nonce: "0x0", gas: "0x3d0900", gasPrice: "0x1", maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1", value: "0x0", type: "0x2", chainId: "0x2648", accessList: [], v: "0x0", r: "0x1", s: "0x1", yParity: "0x0" });
      }
      if (req.method === "eth_getTransactionReceipt" && state.registered) {
        return ok({ transactionHash: req.params[0], transactionIndex: "0x0", blockHash: "0x" + "cd".repeat(32), blockNumber: "0x10", from: ACCOUNT, to: REGISTRY, cumulativeGasUsed: "0x3d0900", gasUsed: "0x3d0900", contractAddress: null, logs: [], logsBloom: "0x" + "00".repeat(256), status: "0x1", effectiveGasPrice: "0x1", type: "0x2" });
      }
      const live = await rpc(req.method, req.params as unknown[]);
      return { jsonrpc: "2.0", id: req.id, ...(live.error ? { error: live.error } : { result: live.result }) };
    };
    const out = Array.isArray(body) ? await Promise.all(body.map(handle)) : await handle(body);
    await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(out) });
  });
}

/** The injected mock wallet usually auto-connects (it reports an authorised account); click through only if not. */
async function connect(page: Page) {
  const connectBtn = page.getByRole("button", { name: /connect wallet/i }).first();
  const connected = page.getByText(/0x11…1111/);
  await Promise.race([connectBtn.waitFor({ timeout: 15000 }).catch(() => {}), connected.waitFor({ timeout: 15000 }).catch(() => {})]);
  if (await connectBtn.isVisible().catch(() => false)) {
    await connectBtn.click();
    await page.getByText(/browser wallet|metamask/i).first().click();
  }
  await connected.first().waitFor({ timeout: 15000 });
}

const URL = "http://localhost:4181/#/register";

try {
  // ------------------------------------------------------- no wallet: everything locked
  {
    const { page } = await newPage("0x2648", false);
    await installFakeChain(page, { registered: null });
    await page.goto(URL);
    await page.getByText("Connect your wallet").waitFor();
    check("without a wallet, steps 2-4 are locked", (await page.locator(".step.locked").count()) === 3);
    check("without a wallet, register is disabled", await page.getByRole("button", { name: /sign and register/i }).isDisabled());
    await page.context().close();
  }

  // ---------------------------------------------------------------- happy path
  {
    const { page, errors, requestBodies } = await newPage();
    const state: { registered: null | { args: readonly unknown[] } } = { registered: null };
    await installFakeChain(page, state);
    await page.goto(URL);
    await connect(page);
    check("wallet connected: step 2 is unlocked", (await page.locator(".step.locked").count()) >= 0 && (await page.locator("#q1").isVisible()));
    await page.getByText("Your recovery phrase").waitFor();
    await page.waitForFunction(() => document.querySelectorAll(".step.locked").length === 0 || document.querySelector('[data-testid=phrase]'));

    const words = await page.locator('[data-testid=phrase] span').allTextContents().then((a) => a.map((t) => t.replace(/^\d+/, "")));
    check("24-word phrase shown", words.length === 24, `(${words.length})`);

    // The register button must stay disabled until the backup quiz, details and review are done.
    const registerBtn = page.getByRole("button", { name: /sign and register/i });
    check("cannot register before finishing the steps", await registerBtn.isDisabled());

    const labels = await page.locator("label[for=q1], label[for=q2]").allTextContents();
    const idx = labels.map((l) => Number(/#(\d+)/.exec(l)![1]) - 1);
    await page.fill("#q1", "wrong");
    await page.fill("#q2", words[idx[1]!]!);
    await page.waitForTimeout(300);
    check("wrong quiz answer keeps later steps locked", await page.locator(".step.locked").count() >= 2);
    await page.fill("#q1", words[idx[0]!]!);
    await page.fill("#name", "Acme Supplies");
    check("payout defaults to the connected account", (await page.inputValue("#payout")).toLowerCase() === ACCOUNT);
    check("still disabled until the payout review box is ticked", await registerBtn.isDisabled());
    await page.getByRole("checkbox").check();
    await registerBtn.click();
    await page.waitForFunction(() => (window as unknown as { __sent: unknown }).__sent, null, { timeout: 30000 });
    const sent = (await page.evaluate(() => (window as unknown as { __sent: { to: string; from: string; data: Hex } }).__sent));
    check("transaction goes to the registry from the connected account", sent.to.toLowerCase() === REGISTRY && sent.from.toLowerCase() === ACCOUNT);

    const dec = decodeFunctionData({ abi: businessRegistryAbi, data: sent.data });
    check("calls register()", dec.functionName === "register");
    const [name, pk, kem, payout, sig] = dec.args as [string, Hex, Hex, `0x${string}`, Hex];
    const keys = deriveBusinessKeys(words.join(" "));
    check("name and payout are what the user typed", name === "Acme Supplies" && payout.toLowerCase() === ACCOUNT);
    check("signing key submitted is derived from the shown phrase", pk === bytesToHex(keys.signing.publicKey));
    check("encryption key submitted is derived from the shown phrase", kem === bytesToHex(keys.seal.mlkemPublicKey));
    check("key and signature sizes match the chain (2592 / 1568 / 4627)", hexToBytes(pk).length === 2592 && hexToBytes(kem).length === 1568 && hexToBytes(sig).length === 4627);

    const digest = registerDigest({ chainId: 9800, registry: REGISTRY, account: ACCOUNT, name, mlkemPublicKey: hexToBytes(kem), payout, nonce: 0n });
    check("signature verifies locally over the binding digest", mldsa87.verify(hexToBytes(pk), hexToBytes(digest), hexToBytes(sig)));

    // The real chain's verifier, fed exactly what the browser produced.
    const verifyData = (s: Hex) => encodeFunctionData({
      abi: [{ type: "function", name: "pqcVerify", stateMutability: "view", inputs: [{ type: "bytes" }, { type: "bytes" }, { type: "bytes" }], outputs: [{ type: "bool" }] }],
      args: [pk, s, digest],
    });
    const good = await rpc("eth_call", [{ to: PRECOMPILE, data: verifyData(sig) }, "latest"]);
    const tampered = ("0x" + (parseInt(sig.slice(2, 4), 16) ^ 1).toString(16).padStart(2, "0") + sig.slice(4)) as Hex;
    const bad = await rpc("eth_call", [{ to: PRECOMPILE, data: verifyData(tampered) }, "latest"]);
    check("LIVE testnet pqcVerify accepts the browser's signature", BigInt(good.result ?? "0x0") === 1n);
    check("LIVE testnet pqcVerify rejects a tampered copy", BigInt(bad.result ?? "0x1") === 0n);

    // Complete the flow: chain now "has" the business; receipt arrives.
    state.registered = { args: dec.args as readonly unknown[] };
    await page.getByText(/Registered: Acme Supplies/).waitFor({ timeout: 30000 });
    check("success screen shows the registered business", true);

    // Privacy: no secret ever left the browser.
    const secrets = [words.join(" "), words.slice(0, 4).join(" "), bytesToHex(keys.signing.secretKey).slice(2, 66), bytesToHex(keys.seal.mlkemSecretKey).slice(2, 66), bytesToHex(keys.seal.seed).slice(2)];
    const leaked = secrets.filter((s) => requestBodies.some((b) => b.toLowerCase().includes(s.toLowerCase())));
    check("no recovery phrase or secret key appears in any network request", leaked.length === 0);
    check("no console or page errors", errors.length === 0, errors.join(" | "));
    await page.context().close();
  }

  // ------------------------------------------------------------ import validation
  {
    const { page } = await newPage();
    await installFakeChain(page, { registered: null });
    await page.goto(URL);
    await connect(page);
    await page.getByText("I already have one").click();
    await page.fill("#imp", "not a real phrase");
    await page.getByText(/not a valid 24-word phrase/).waitFor();
    check("importing a bad phrase shows a plain-English error", true);
    check("and keeps registration locked", await page.getByRole("button", { name: /sign and register/i }).isDisabled());
    const phrase = deriveBusinessKeys; void phrase;
    await page.context().close();
  }

  // ------------------------------------------------------------------ wrong network
  {
    const { page } = await newPage("0x1");
    await installFakeChain(page, { registered: null });
    await page.goto(URL);
    await page.getByText(/your wallet is on the wrong network/i).waitFor({ timeout: 15000 }); // auto-connected on chain 0x1
    check("wrong network shows a switch button and keeps steps locked", (await page.getByRole("button", { name: /switch to qorechain testnet/i }).count()) === 1 && (await page.locator(".step.locked").count()) >= 3);
    await page.context().close();
  }
} catch (e) {
  console.error("E2E crashed:", e);
  failures++;
} finally {
  await browser.close();
  server.httpServer.close();
  fs.rmSync(path.join(root, "dist-e2e"), { recursive: true, force: true });
}
console.log(failures ? `\nE2E: ${failures} FAILED` : "\nE2E: ALL PASSED");
process.exit(failures ? 1 : 0);
