/**
 * Screen 2 (create + send invoice) end-to-end, in real headless Chrome.
 *  - Mock EIP-1193 wallet records the anchor transaction it is asked to send.
 *  - A fake chain answers BusinessRegistry / InvoiceAnchor reads (JSON-RPC intercepted in the browser).
 *  - The REAL truebill-store runs locally and receives the real upload.
 *  - Crypto is checked for real: the customer opens the stored envelope, the anchored hash and signature
 *    verify locally, and the LIVE testnet pqcVerify precompile accepts the signature the browser produced.
 * Not covered (needs a funded account + deployment): a mined anchor transaction.
 */
import { mldsa87 } from "@qorechain/pqc";
import { chromium, type Page } from "playwright-core";
import { build, preview } from "vite";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { bytesToHex, decodeFunctionData, encodeFunctionData, encodeFunctionResult, hexToBytes, keccak256, stringToBytes, type Hex } from "viem";
import { deriveBusinessKeys, generateBusinessMnemonic, invoiceHash, openInvoice } from "truebill-envelope";
import { createStore } from "../../packages/truebill-store/src/index";
import { businessRegistryAbi } from "../src/abi/businessRegistry";
import { invoiceAnchorAbi } from "../src/abi/invoiceAnchor";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = "0x5555555555555555555555555555555555555555" as const;
const ANCHOR = "0x6666666666666666666666666666666666666666" as const;
const ACCOUNT = "0x1111111111111111111111111111111111111111" as const;
const CUSTOMER = "0x2222222222222222222222222222222222222222" as const;
const PAYOUT = "0x3333333333333333333333333333333333333333" as const;
const RPC = "https://evm-testnet.qore.host";
const PRECOMPILE = "0x0000000000000000000000000000000000000a01";
const ZERO = "0x0000000000000000000000000000000000000000" as const;

let failures = 0;
const check = (name: string, ok: boolean, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
  if (!ok) failures++;
};
async function rpc(method: string, params: unknown[] = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await r.json()) as { result?: Hex; error?: { message: string } };
}

// ---- actors: two businesses, each with their own phrase ----
const issuerPhrase = generateBusinessMnemonic();
const customerPhrase = generateBusinessMnemonic();
const outsiderPhrase = generateBusinessMnemonic();
const issuer = deriveBusinessKeys(issuerPhrase);
const customer = deriveBusinessKeys(customerPhrase);
const outsider = deriveBusinessKeys(outsiderPhrase);

// ---- real envelope store ----
const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-e2e-store-"));
const store = createStore({ dir: storeDir });
await new Promise<void>((r) => store.listen(0, r));
const STORE = `http://localhost:${(store.address() as AddressInfo).port}`;

process.env.VITE_BUSINESS_REGISTRY = REGISTRY;
process.env.VITE_INVOICE_ANCHOR = ANCHOR;
process.env.VITE_STORE_URL = STORE;
await build({ root, logLevel: "error", build: { outDir: "dist-e2e-inv", emptyOutDir: true } });
const server = await preview({ root, build: { outDir: "dist-e2e-inv" }, preview: { port: 4182, strictPort: true } });
const URL = "http://localhost:4182/";

const chrome = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p): p is string => !!p && fs.existsSync(p));
if (!chrome) throw new Error("Chrome not found; set CHROME_PATH");
const browser = await chromium.launch({ executablePath: chrome, headless: true });

const mockWallet = `(() => {
  const listeners = {}; window.__sent = null;
  window.ethereum = {
    isMetaMask: true,
    request: async ({ method, params }) => {
      switch (method) {
        case 'eth_requestAccounts': case 'eth_accounts': return ['${ACCOUNT}'];
        case 'eth_chainId': return '0x2648';
        case 'net_version': return '9800';
        case 'wallet_switchEthereumChain': return null;
        case 'wallet_getPermissions': case 'wallet_requestPermissions': return [{ parentCapability: 'eth_accounts' }];
        case 'eth_sendTransaction': window.__sent = params[0]; return '0x' + 'ab'.repeat(32);
        default: throw Object.assign(new Error('mock wallet: unsupported ' + method), { code: 4200 });
      }
    },
    on: (e, f) => { (listeners[e] ||= []).push(f); },
    removeListener: (e, f) => { listeners[e] = (listeners[e] || []).filter((x) => x !== f); },
  };
})();`;

const bizResult = (k: ReturnType<typeof deriveBusinessKeys> | null, name: string) => {
  const empty = { name: "", mldsaPubKey: "0x", mlkemPubKey: "0x", payout: ZERO, pendingPayout: ZERO, effectiveAt: 0n, registeredAt: 0n, verifiedLevel: 0 } as const;
  const business = k ? { ...empty, name, mldsaPubKey: bytesToHex(k.signing.publicKey), mlkemPubKey: bytesToHex(k.seal.mlkemPublicKey), payout: PAYOUT, registeredAt: 1n } : empty;
  return [business, !!k, false, false] as const;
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
  return { page, errors, requests };
}

type ChainState = { anchored: boolean; customerRegistered: boolean };
function installFakeChain(page: Page, state: ChainState) {
  return page.route(RPC, async (route) => {
    const body = route.request().postDataJSON() as { id: number; method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[];
    const handle = async (req: { id: number; method: string; params: unknown[] }) => {
      const ok = (result: unknown) => ({ jsonrpc: "2.0", id: req.id, result });
      if (req.method === "eth_call") {
        const call = req.params[0] as { to: string; data: Hex };
        const to = call.to?.toLowerCase();
        if (to === REGISTRY) {
          const { functionName, args } = decodeFunctionData({ abi: businessRegistryAbi, data: call.data });
          if (functionName === "getBusiness") {
            const who = (args![0] as string).toLowerCase();
            const r = who === ACCOUNT ? bizResult(issuer, "Acme Supplies") : who === CUSTOMER && state.customerRegistered ? bizResult(customer, "Globex") : bizResult(null, "");
            return ok(encodeFunctionResult({ abi: businessRegistryAbi, functionName, result: r }));
          }
        }
        if (to === ANCHOR) {
          const { functionName, args } = decodeFunctionData({ abi: invoiceAnchorAbi, data: call.data });
          if (functionName === "invoiceKey") return ok(encodeFunctionResult({ abi: invoiceAnchorAbi, functionName, result: keccak256(`0x${(args![0] as string).slice(2).padStart(64, "0")}${(args![1] as string).slice(2)}` as Hex) }));
          if (functionName === "exists") return ok(encodeFunctionResult({ abi: invoiceAnchorAbi, functionName, result: false }));
        }
      }
      if (req.method === "eth_getTransactionByHash" && state.anchored) {
        return ok({ hash: req.params[0], blockHash: "0x" + "cd".repeat(32), blockNumber: "0x10", transactionIndex: "0x0", from: ACCOUNT, to: ANCHOR, input: "0x", nonce: "0x0", gas: "0x3d0900", gasPrice: "0x1", maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1", value: "0x0", type: "0x2", chainId: "0x2648", accessList: [], v: "0x0", r: "0x1", s: "0x1", yParity: "0x0" });
      }
      if (req.method === "eth_getTransactionReceipt" && state.anchored) {
        return ok({ transactionHash: req.params[0], transactionIndex: "0x0", blockHash: "0x" + "cd".repeat(32), blockNumber: "0x10", from: ACCOUNT, to: ANCHOR, cumulativeGasUsed: "0x3d0900", gasUsed: "0x3d0900", contractAddress: null, logs: [], logsBloom: "0x" + "00".repeat(256), status: "0x1", effectiveGasPrice: "0x1", type: "0x2" });
      }
      const live = await rpc(req.method, req.params as unknown[]);
      return { jsonrpc: "2.0", id: req.id, ...(live.error ? { error: live.error } : { result: live.result }) };
    };
    const out = Array.isArray(body) ? await Promise.all(body.map(handle)) : await handle(body);
    await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(out) });
  });
}

async function connectAndOpenInvoiceTab(page: Page) {
  await page.goto(URL + "#/invoice");
  const connectBtn = page.getByRole("button", { name: /connect wallet/i }).first();
  const connected = page.getByText(/0x11…1111/);
  await Promise.race([connectBtn.waitFor({ timeout: 15000 }).catch(() => {}), connected.waitFor({ timeout: 15000 }).catch(() => {})]);
  if (await connectBtn.isVisible().catch(() => false)) {
    await connectBtn.click();
    await page.getByText(/browser wallet|metamask/i).first().click();
  }
  await connected.first().waitFor({ timeout: 15000 });
  await page.getByRole("button", { name: "New invoice" }).click();
}

async function fillForm(page: Page, customerAddr: string) {
  await page.fill("#customer", customerAddr);
  await page.fill('[aria-label="Description 1"]', "Logo design");
  await page.fill('[aria-label="Quantity 1"]', "2");
  await page.fill('[aria-label="Unit price 1"]', "225.50");
  await page.getByRole("button", { name: "Add line" }).click();
  await page.fill('[aria-label="Description 2"]', "Icon set");
  await page.fill('[aria-label="Unit price 2"]', "19.99");
  await page.fill("#memo", "Milestone 1");
}

try {
  // ------------------------------------------------------------- locked states
  {
    const { page } = await newPage();
    await installFakeChain(page, { anchored: false, customerRegistered: true });
    await connectAndOpenInvoiceTab(page);
    await page.getByText("Unlock your signing keys").waitFor();
    const send = page.getByRole("button", { name: /sign, encrypt and send/i });
    check("send is disabled before keys are unlocked", await send.isDisabled());

    await page.fill("#phrase", outsiderPhrase);
    await page.getByText(/do not match the ones registered/).waitFor();
    check("a valid phrase for DIFFERENT keys is refused with a plain explanation", true);
    check("and the send button stays disabled", await send.isDisabled());

    await page.fill("#phrase", "not twenty four words");
    await page.getByText(/not a valid 24-word phrase/).waitFor();
    check("a malformed phrase is rejected", true);
    await page.context().close();
  }

  // ---------------------------------------------------------------- happy path
  {
    const { page, errors, requests } = await newPage();
    const state: ChainState = { anchored: false, customerRegistered: true };
    await installFakeChain(page, state);
    await connectAndOpenInvoiceTab(page);
    await page.fill("#phrase", issuerPhrase);
    await page.getByText(/Matches your registered keys/).waitFor({ timeout: 15000 });
    check("the correct phrase unlocks and matches the registered keys", true);

    const send = page.getByRole("button", { name: /sign, encrypt and send/i });
    check("send stays disabled while the form is empty", await send.isDisabled());
    await fillForm(page, ACCOUNT);
    await page.getByText(/cannot invoice your own account/).waitFor();
    check("invoicing yourself is blocked", await send.isDisabled());
    await page.fill("#customer", CUSTOMER); // form already filled by the first call
    await page.waitForTimeout(200);
    const totalText = await page.getByTestId("total").innerText();
    check("total is computed exactly (2 x 225.50 + 19.99 = 470.99)", /470\.99 fUSD/.test(totalText), totalText);
    check("the payout address shown is the registry one, not editable", (await page.getByText(/Invoices cannot name another/).count()) === 1 && (await page.locator("input#payout").count()) === 0);
    await send.click();
    await page.waitForFunction(() => (window as unknown as { __sent: unknown }).__sent, null, { timeout: 60000 });
    const sent = await page.evaluate(() => (window as unknown as { __sent: { to: string; from: string; data: Hex } }).__sent);
    check("the anchor transaction goes to InvoiceAnchor from the connected account", sent.to.toLowerCase() === ANCHOR && sent.from.toLowerCase() === ACCOUNT);

    const dec = decodeFunctionData({ abi: invoiceAnchorAbi, data: sent.data });
    check("calls anchor()", dec.functionName === "anchor");
    const [id32, cust, hash, amount, uri, sig] = dec.args as [Hex, `0x${string}`, Hex, bigint, string, Hex];
    check("customer and amount match the form (470.99 fUSD = 470990000)", cust.toLowerCase() === CUSTOMER && amount === 470_990_000n);
    check("signature is 4627 bytes", hexToBytes(sig).length === 4627);
    check("envelope URI points at the store and is content-addressed", uri.startsWith(`${STORE}/e/`) && /\/e\/[0-9a-f]{64}$/.test(uri));

    // The envelope really is in the store, and its address is the sha256 of its bytes.
    const blob = new Uint8Array(await (await fetch(uri)).arrayBuffer());
    check("stored bytes hash to the address in the URI", createHash("sha256").update(blob).digest("hex") === uri.split("/").pop());
    const asText = new TextDecoder("latin1").decode(blob);
    check("the store holds ciphertext: no invoice text, names or amounts in it", !/Logo design|Icon set|Milestone|470\.99|Acme|truebill\/1/.test(asText));

    // Customer opens it with their own keys; the anchored hash is the hash of what they see.
    const opened = openInvoice({ envelope: blob, keys: customer.seal });
    check("the customer can open it and sees the invoice", opened.invoice.lines.length === 2 && opened.invoice.total === "470.99" && opened.invoice.customer.toLowerCase() === CUSTOMER);
    check("invoice is in fUSD, issued by the connected account, with no payout field", opened.invoice.currency === "fUSD" && opened.invoice.issuer.toLowerCase() === ACCOUNT && !("payout" in opened.invoice));
    check("anchored hash equals the recomputed hash of the decrypted invoice", hash === bytesToHex(invoiceHash(opened.invoice)));
    check("the on-chain id matches the invoice id inside", id32 === keccak256(stringToBytes(opened.invoice.invoiceId)));
    check("the signature on chain equals the one inside the envelope", sig === bytesToHex(opened.signature));
    check("the issuer's own copy opens with the issuer's keys", openInvoice({ envelope: blob, keys: issuer.seal }).invoice.invoiceId === opened.invoice.invoiceId);
    let outsiderBlocked = false;
    try { openInvoice({ envelope: blob, keys: outsider.seal }); } catch { outsiderBlocked = true; }
    check("a third party cannot open it", outsiderBlocked);

    check("signature verifies locally over the anchored hash under the issuer's key", mldsa87.verify(issuer.signing.publicKey, hexToBytes(hash), hexToBytes(sig)));
    const verifyData = (s: Hex) => encodeFunctionData({
      abi: [{ type: "function", name: "pqcVerify", stateMutability: "view", inputs: [{ type: "bytes" }, { type: "bytes" }, { type: "bytes" }], outputs: [{ type: "bool" }] }],
      args: [bytesToHex(issuer.signing.publicKey), s, hash],
    });
    const good = await rpc("eth_call", [{ to: PRECOMPILE, data: verifyData(sig) }, "latest"]);
    const tampered = ("0x" + (parseInt(sig.slice(2, 4), 16) ^ 1).toString(16).padStart(2, "0") + sig.slice(4)) as Hex;
    const bad = await rpc("eth_call", [{ to: PRECOMPILE, data: verifyData(tampered) }, "latest"]);
    check("LIVE testnet pqcVerify accepts the invoice signature the browser produced", BigInt(good.result ?? "0x0") === 1n);
    check("LIVE testnet pqcVerify rejects a tampered copy", BigInt(bad.result ?? "0x1") === 0n);

    state.anchored = true;
    await page.getByText(/Invoice INV-\d+-\d+ sent/).waitFor({ timeout: 30000 });
    check("success screen shows the sent invoice", true);

    const secrets = [issuerPhrase, issuerPhrase.split(" ").slice(0, 4).join(" "), bytesToHex(issuer.signing.secretKey).slice(2, 66), bytesToHex(issuer.seal.mlkemSecretKey).slice(2, 66)];
    const leaked = secrets.filter((s) => requests.some((b) => b.toLowerCase().includes(s.toLowerCase())));
    check("no recovery phrase or secret key appears in any network request", leaked.length === 0);
    const plain = requests.filter((b) => /Logo design|Icon set|Milestone 1/.test(b));
    check("no invoice plaintext appears in any network request", plain.length === 0, plain[0]?.slice(0, 80) ?? "");
    check("no console or page errors", errors.length === 0, errors.join(" | "));
    await page.context().close();
  }

  // -------------------------------------------------- failure: store unreachable
  {
    const { page } = await newPage();
    await installFakeChain(page, { anchored: false, customerRegistered: true });
    await page.route(`${STORE}/**`, (r) => r.abort());
    await connectAndOpenInvoiceTab(page);
    await page.fill("#phrase", issuerPhrase);
    await page.getByText(/Matches your registered keys/).waitFor({ timeout: 15000 });
    await fillForm(page, CUSTOMER);
    await page.getByRole("button", { name: /sign, encrypt and send/i }).click();
    await page.getByText(/Could not reach the envelope store/).waitFor({ timeout: 30000 });
    check("store down: plain-English error shown", true);
    check("store down: no transaction was sent", (await page.evaluate(() => (window as unknown as { __sent: unknown }).__sent)) === null);
    await page.context().close();
  }

  // --------------------------------------------- failure: customer has no key
  {
    const { page } = await newPage();
    await installFakeChain(page, { anchored: false, customerRegistered: false });
    await connectAndOpenInvoiceTab(page);
    await page.fill("#phrase", issuerPhrase);
    await page.getByText(/Matches your registered keys/).waitFor({ timeout: 15000 });
    await fillForm(page, CUSTOMER);
    await page.getByRole("button", { name: /sign, encrypt and send/i }).click();
    await page.getByText(/has not registered an encryption key/).waitFor({ timeout: 30000 });
    check("customer without a key: refuses to send, explains why", true);
    check("customer without a key: nothing uploaded and no transaction sent",
      fs.readdirSync(storeDir).length === 1 && (await page.evaluate(() => (window as unknown as { __sent: unknown }).__sent)) === null);
    await page.context().close();
  }
} catch (e) {
  console.error("E2E crashed:", e);
  failures++;
} finally {
  await browser.close();
  server.httpServer.close();
  store.close();
  fs.rmSync(path.join(root, "dist-e2e-inv"), { recursive: true, force: true });
  fs.rmSync(storeDir, { recursive: true, force: true });
}
console.log(failures ? `\nE2E: ${failures} FAILED` : "\nE2E: ALL PASSED");
process.exit(failures ? 1 : 0);
