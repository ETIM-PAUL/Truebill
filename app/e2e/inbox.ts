/**
 * Screens 3-4 (inbox + invoice detail) end-to-end, in real headless Chrome.
 *  - The REAL truebill-store serves real sealed envelopes; the REAL envelope/verify code runs in the browser.
 *  - A fake chain answers registry/anchor/token reads and the InvoiceAnchored event log; a mock wallet records
 *    the transactions the Pay button asks it to send.
 * Cases: genuine (green), tampered (red), impersonation by another key (red), not encrypted to you (unreadable), already paid (grey).
 */
import { chromium, type Page } from "playwright-core";
import { build, preview } from "vite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { bytesToHex, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, keccak256, stringToBytes, type Hex } from "viem";
import { deriveBusinessKeys, generateBusinessMnemonic, sealInvoice, newNonce, invoiceHash, type Invoice } from "truebill-envelope";
import { createStore } from "../../packages/truebill-store/src/index";
import { businessRegistryAbi } from "../src/abi/businessRegistry";
import { invoiceAnchorAbi } from "../src/abi/invoiceAnchor";
import { erc20Abi } from "../src/lib/erc20";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = "0x5555555555555555555555555555555555555555" as const;
const ANCHOR = "0x6666666666666666666666666666666666666666" as const;
const TOKEN = "0x97143B771D34ddb9130b807b135Ae675A5a963CA".toLowerCase();
const ACME = "0x1111111111111111111111111111111111111111" as const;
const ME = "0x2222222222222222222222222222222222222222" as const; // the connected customer
const SCAMMER = "0x9999999999999999999999999999999999999999" as const;
const ACME_PAYOUT = "0x3333333333333333333333333333333333333333" as const;
const SCAM_PAYOUT = "0x8888888888888888888888888888888888888888" as const;
const RPC = "https://evm-testnet.qore.host";
const ZERO = "0x0000000000000000000000000000000000000000" as const;

let failures = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`); if (!ok) failures++; };
async function rpc(method: string, params: unknown[] = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await r.json()) as { result?: Hex; error?: { message: string } };
}

const me = deriveBusinessKeys(generateBusinessMnemonic());
const mePhrase = generateBusinessMnemonic();
const meKeys = deriveBusinessKeys(mePhrase);
void me;
const acme = deriveBusinessKeys(generateBusinessMnemonic());
const scam = deriveBusinessKeys(generateBusinessMnemonic());
const stranger = deriveBusinessKeys(generateBusinessMnemonic());

const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-e2e-inbox-"));
const store = createStore({ dir: storeDir });
await new Promise<void>((r) => store.listen(0, r));
const STORE = `http://localhost:${(store.address() as AddressInfo).port}`;

async function putBlob(bytes: Uint8Array) {
  const h = createHash("sha256").update(bytes).digest("hex");
  const r = await fetch(`${STORE}/e/${h}`, { method: "PUT", body: bytes as BodyInit });
  if (!r.ok) throw new Error("store put failed");
  return `${STORE}/e/${h}`;
}

const mk = (id: string, issuer: string, lines: { description: string; qty: number; unitPrice: string }[], total: string): Invoice => ({
  version: "truebill/1", invoiceId: id, issuer, customer: ME, issuedAt: "2026-11-26T10:00:00Z", dueAt: "2026-12-20T23:59:59Z",
  currency: "fUSD", lines, total, memo: undefined as never, nonce: newNonce(),
});
const strip = (i: Invoice): Invoice => { const { memo, ...rest } = i; void memo; return rest as Invoice; };

interface Rec { key: Hex; issuer: string; customer: string; invoiceId: Hex; invoiceHash: Hex; amount: bigint; uri: string; paid: boolean }
const records: Rec[] = [];
const idKey = (issuer: string, id: string) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [issuer as Hex, keccak256(stringToBytes(id))]));
async function addRecord(opts: { invoice: Invoice; sealWith: ReturnType<typeof deriveBusinessKeys>; sealTo?: ReturnType<typeof deriveBusinessKeys>; anchorIssuer: string; anchorHashOf?: Invoice; anchorAmount?: bigint; paid?: boolean }) {
  const sealed = sealInvoice({ invoice: opts.invoice, issuerSigningKey: opts.sealWith.signing.secretKey, recipients: [{ mlkemPublicKey: (opts.sealTo ?? meKeys).seal.mlkemPublicKey }] });
  const uri = await putBlob(sealed.envelope);
  const hashed = opts.anchorHashOf ?? opts.invoice;
  records.push({
    key: idKey(opts.anchorIssuer, opts.invoice.invoiceId), issuer: opts.anchorIssuer, customer: ME,
    invoiceId: keccak256(stringToBytes(opts.invoice.invoiceId)), invoiceHash: bytesToHex(invoiceHash(hashed)),
    amount: opts.anchorAmount ?? BigInt(Math.round(Number(opts.invoice.total) * 1e6)), uri, paid: !!opts.paid,
  });
}

const goodLines = [{ description: "Logo design", qty: 1, unitPrice: "450.00" }];
await addRecord({ invoice: strip(mk("INV-GENUINE", ACME, goodLines, "450")), sealWith: acme, anchorIssuer: ACME });
// Tampered: Acme anchored 450, but the envelope the customer fetched says 4500 (Acme's key signs it, record differs).
await addRecord({ invoice: strip(mk("INV-TAMPERED", ACME, [{ description: "Logo design", qty: 10, unitPrice: "450.00" }], "4500")), sealWith: acme, anchorIssuer: ACME, anchorHashOf: strip(mk("INV-TAMPERED", ACME, goodLines, "450")), anchorAmount: 450_000_000n });
// Impersonation: claims to be Acme, but signed by the scammer's key and anchored under the scammer's own address.
await addRecord({ invoice: strip(mk("INV-SCAM", ACME, goodLines, "450")), sealWith: scam, anchorIssuer: SCAMMER });
// Sealed to somebody else's key.
await addRecord({ invoice: strip(mk("INV-OTHER", ACME, goodLines, "450")), sealWith: acme, sealTo: stranger, anchorIssuer: ACME });
// Already paid.
await addRecord({ invoice: strip(mk("INV-PAID", ACME, goodLines, "450")), sealWith: acme, anchorIssuer: ACME, paid: true });

const LIVE_HEAD = BigInt((await rpc("eth_blockNumber")).result as string);
const BASE = LIVE_HEAD - 20n; // logs sit just below the live head, so the (chunked) scan stays small
process.env.VITE_ANCHOR_FROM_BLOCK = BASE.toString();
process.env.VITE_BUSINESS_REGISTRY = REGISTRY;
process.env.VITE_INVOICE_ANCHOR = ANCHOR;
process.env.VITE_STORE_URL = STORE;
await build({ root, logLevel: "error", build: { outDir: "dist-e2e-inbox", emptyOutDir: true } });
const server = await preview({ root, build: { outDir: "dist-e2e-inbox" }, preview: { port: 4183, strictPort: true } });
const URL = "http://localhost:4183/";

const chrome = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p): p is string => !!p && fs.existsSync(p));
if (!chrome) throw new Error("Chrome not found; set CHROME_PATH");
const browser = await chromium.launch({ executablePath: chrome, headless: true });

const mockWallet = `(() => {
  const listeners = {}; window.__sent = [];
  window.ethereum = { isMetaMask: true,
    request: async ({ method, params }) => {
      switch (method) {
        case 'eth_requestAccounts': case 'eth_accounts': return ['${ME}'];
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
  const empty = { name: "", mldsaPubKey: "0x", mlkemPubKey: "0x", payout: ZERO, pendingPayout: ZERO, effectiveAt: 0n, registeredAt: 0n, verifiedLevel: 0 } as const;
  const reg = (k: ReturnType<typeof deriveBusinessKeys>, name: string, payout: `0x${string}`) =>
    [{ ...empty, name, mldsaPubKey: bytesToHex(k.signing.publicKey), mlkemPubKey: bytesToHex(k.seal.mlkemPublicKey), payout, registeredAt: 1n }, true, false, false] as const;
  if (who === ACME) { const r = reg(acme, "Acme Supplies", ACME_PAYOUT); return [r[0], r[1], r[2], state.acmePending] as const; }
  if (who === SCAMMER) return reg(scam, "Totally Legit Ltd", SCAM_PAYOUT);
  return [empty, false, false, false] as const;
};

const state = { paidKeys: new Set<string>(), balance: 1_000_000_000n, allowance: 0n, acmePending: false };

function installFakeChain(page: Page) {
  return page.route(RPC, async (route) => {
    const body = route.request().postDataJSON() as { id: number; method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[];
    const handle = async (req: { id: number; method: string; params: unknown[] }) => {
      const ok = (result: unknown) => ({ jsonrpc: "2.0", id: req.id, result });
      if (req.method === "eth_getLogs") {
        const f = req.params[0] as { fromBlock?: string; toBlock?: string };
        const lo = f.fromBlock && f.fromBlock.startsWith("0x") ? BigInt(f.fromBlock) : 0n;
        const hi = f.toBlock && f.toBlock.startsWith("0x") ? BigInt(f.toBlock) : 2n ** 62n;
        const topics = encodeEventTopics({ abi: invoiceAnchorAbi, eventName: "InvoiceAnchored", args: { customer: ME } });
        void f;
        return ok(records.map((r, i) => ({ r, i })).filter(({ i }) => BASE + BigInt(i) >= lo && BASE + BigInt(i) <= hi).map(({ r, i }) => ({
          address: ANCHOR, blockNumber: "0x" + (BASE + BigInt(i)).toString(16), blockHash: "0x" + "cd".repeat(32), transactionHash: "0x" + (i + 1).toString(16).padStart(2, "0").repeat(32),
          transactionIndex: "0x0", logIndex: "0x" + i.toString(16), removed: false,
          topics: [topics[0], r.key, "0x" + r.issuer.slice(2).padStart(64, "0"), "0x" + r.customer.slice(2).padStart(64, "0")],
          data: encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "uint128" }, { type: "string" }], [r.invoiceId, r.invoiceHash as Hex, r.amount, r.uri]),
        })));
      }
      if (req.method === "eth_call") {
        const call = req.params[0] as { to: string; data: Hex };
        const to = call.to?.toLowerCase();
        if (to === REGISTRY) {
          const { functionName, args } = decodeFunctionData({ abi: businessRegistryAbi, data: call.data });
          if (functionName === "getBusiness") return ok(encodeFunctionResult({ abi: businessRegistryAbi, functionName, result: bizResult(args![0] as string) }));
        }
        if (to === ANCHOR) {
          const { functionName, args } = decodeFunctionData({ abi: invoiceAnchorAbi, data: call.data });
          if (functionName === "invoiceKey") return ok(encodeFunctionResult({ abi: invoiceAnchorAbi, functionName, result: keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [args![0] as Hex, args![1] as Hex])) }));
          if (functionName === "getInvoice") {
            const r = records.find((x) => x.key === args![0]);
            const paid = !!r && (r.paid || state.paidKeys.has(r.key));
            const inv = r
              ? { issuer: r.issuer as Hex, customer: r.customer as Hex, invoiceHash: r.invoiceHash, amount: r.amount, anchoredAt: 1n, paidAt: paid ? 2n : 0n, disputed: false, paidVia: paid ? 1 : 0, paymentRef: ("0x" + "00".repeat(32)) as Hex, disputeReason: ("0x" + "00".repeat(32)) as Hex, ciphertextURI: r.uri }
              : { issuer: ZERO, customer: ZERO, invoiceHash: ("0x" + "00".repeat(32)) as Hex, amount: 0n, anchoredAt: 0n, paidAt: 0n, disputed: false, paidVia: 0, paymentRef: ("0x" + "00".repeat(32)) as Hex, disputeReason: ("0x" + "00".repeat(32)) as Hex, ciphertextURI: "" };
            return ok(encodeFunctionResult({ abi: invoiceAnchorAbi, functionName, result: inv }));
          }
        }
        if (to === TOKEN) {
          const { functionName } = decodeFunctionData({ abi: erc20Abi, data: call.data });
          if (functionName === "balanceOf") return ok(encodeFunctionResult({ abi: erc20Abi, functionName, result: state.balance }));
          if (functionName === "allowance") return ok(encodeFunctionResult({ abi: erc20Abi, functionName, result: state.allowance }));
        }
      }
      if (req.method === "eth_getTransactionByHash") {
        return ok({ hash: req.params[0], blockHash: "0x" + "cd".repeat(32), blockNumber: "0x30", transactionIndex: "0x0", from: ME, to: ANCHOR, input: "0x", nonce: "0x0", gas: "0x3d0900", gasPrice: "0x1", maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1", value: "0x0", type: "0x2", chainId: "0x2648", accessList: [], v: "0x0", r: "0x1", s: "0x1", yParity: "0x0" });
      }
      if (req.method === "eth_getTransactionReceipt") {
        return ok({ transactionHash: req.params[0], transactionIndex: "0x0", blockHash: "0x" + "cd".repeat(32), blockNumber: "0x30", from: ME, to: ANCHOR, cumulativeGasUsed: "0x3d0900", gasUsed: "0x3d0900", contractAddress: null, logs: [], logsBloom: "0x" + "00".repeat(256), status: "0x1", effectiveGasPrice: "0x1", type: "0x2" });
      }
      const live = await rpc(req.method, req.params as unknown[]);
      return { jsonrpc: "2.0", id: req.id, ...(live.error ? { error: live.error } : { result: live.result }) };
    };
    const out = Array.isArray(body) ? await Promise.all(body.map(handle)) : await handle(body);
    await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(out) });
  });
}

try {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.addInitScript(mockWallet);
  const errors: string[] = [];
  const requests: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|favicon|403|404|aborted/.test(m.text())) errors.push(m.text()); });
  page.on("request", (r) => requests.push(r.url() + " " + (r.postData() ?? "")));
  await installFakeChain(page);

  await page.goto(URL + "#/inbox");
  const connectBtn = page.getByRole("button", { name: /connect wallet/i }).first();
  const connected = page.getByText(/0x22…2222/);
  await Promise.race([connectBtn.waitFor({ timeout: 15000 }).catch(() => {}), connected.waitFor({ timeout: 15000 }).catch(() => {})]);
  if (await connectBtn.isVisible().catch(() => false)) { await connectBtn.click(); await page.getByText(/browser wallet|metamask/i).first().click(); }
  await connected.first().waitFor({ timeout: 15000 });
  await page.getByRole("button", { name: "Inbox" }).click();

  check("before unlocking, the invoice list is locked", (await page.locator(".step.locked").count()) >= 1);
  await page.fill("#inbox-phrase", mePhrase);
  await page.getByLabel("Open invoice INV-GENUINE").waitFor({ timeout: 90000 });
  await page.getByLabel("Open invoice INV-PAID").waitFor({ timeout: 90000 });

  const row = (id: string) => page.getByLabel(`Open invoice ${id}`);
  check("genuine invoice shows green Verified with the business NAME", /Acme Supplies/.test(await row("INV-GENUINE").innerText()) && /✓ Verified/.test(await row("INV-GENUINE").innerText()));
  const tampered = await row("INV-TAMPERED").innerText();
  check("tampered invoice shows red with failed checks", /✕ 1 check failed/.test(tampered), tampered.replace(/\n/g, " | "));
  const scamText = await row("INV-SCAM").innerText();
  check("impersonation shows red and only CLAIMS the name", /✕ 3 checks failed/.test(scamText) && /Claims to be Acme Supplies/.test(scamText), scamText.replace(/\n/g, " | "));
  check("the tampered row also only claims the name", /Claims to be Acme Supplies/.test(tampered));
  check("already-paid invoice shows a neutral Paid badge, not red", /Paid/.test(await row("INV-PAID").innerText()) && !/✕/.test(await row("INV-PAID").innerText()));
  check("an invoice sealed to someone else is shown as unreadable, with a reason", (await page.getByText("Can't open this invoice").count()) === 1 && (await page.getByText(/not encrypted to your keys/).count()) === 1);

  // ---- red detail: Pay is disabled, failing checks named in plain English ----
  await row("INV-TAMPERED").click();
  await page.getByText("Do not pay").waitFor();
  check("red detail: big 'Do not pay' verdict", true);
  check("red detail: Pay button is disabled", await page.getByRole("button", { name: /Pay \(disabled/ }).isDisabled());
  check("red detail: names the failed check in plain English", (await page.getByText(/does not match what the sender recorded on chain/).count()) >= 1);
  check("red detail: shows 5 ticks and 1 cross (signature is genuine, record differs)", (await page.locator("ul.checks li.pass").count()) === 5 && (await page.locator("ul.checks li.fail").count()) === 1);
  await page.getByRole("button", { name: /Back to inbox/ }).click();

  await row("INV-SCAM").click();
  await page.getByText("Do not pay").waitFor();
  check("scam detail: Pay disabled", await page.getByRole("button", { name: /Pay \(disabled/ }).isDisabled());
  check("scam detail: signature/record failures named", (await page.getByText(/never recorded on chain by its sender|does not match this invoice and the sender/).count()) >= 1);
  await page.getByRole("button", { name: /Back to inbox/ }).click();

  // ---- Phase 11: a pending payout change turns an otherwise genuine invoice red until it is final ----
  state.acmePending = true;
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.waitForFunction(() => /✕ 1 check failed/.test(document.querySelector('[aria-label="Open invoice INV-GENUINE"]')?.textContent ?? ""), null, { timeout: 60000 });
  check("pending payout change: the genuine invoice turns red", true);
  await row("INV-GENUINE").click();
  await page.locator(".verdict.red").waitFor();
  check("pending payout change: names it in plain English and disables Pay", (await page.getByText(/pending change to their payout address/).count()) === 1 && await page.getByRole("button", { name: /Pay \(disabled/ }).isDisabled());
  await page.getByRole("button", { name: /Back to inbox/ }).click();
  state.acmePending = false;
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.waitForFunction(() => /✓ Verified/.test(document.querySelector('[aria-label="Open invoice INV-GENUINE"]')?.textContent ?? ""), null, { timeout: 60000 });
  check("once the change is cancelled or final, the invoice is green again", true);

  // ---- green detail and the pay flow ----
  await row("INV-GENUINE").click();
  await page.getByText("✓ Verified: Acme Supplies").waitFor();
  check("green detail: six ticks, no crosses", (await page.locator("ul.checks li.pass").count()) === 6 && (await page.locator("ul.checks li.fail").count()) === 0);
  check("green detail: shows lines and the registry payout, not any invoice-supplied one", (await page.getByText("Logo design").count()) >= 1 && (await page.getByText(/0x3333…3333/).count()) >= 1);
  const payBtn = page.getByRole("button", { name: /^Pay 450 fUSD$/ });
  check("green detail: Pay is enabled", await payBtn.isEnabled());
  // The fake chain must already read "paid" by the time the app re-checks after the receipt, as a real chain would.
  state.paidKeys.add(records[0]!.key);
  await payBtn.click();
  await page.waitForFunction(() => (window as unknown as { __sent: unknown[] }).__sent.length >= 2, null, { timeout: 60000 });
  const sent = await page.evaluate(() => (window as unknown as { __sent: { to: string; data: Hex }[] }).__sent);
  const approve = decodeFunctionData({ abi: erc20Abi, data: sent[0]!.data });
  check("first tx: approve of EXACTLY the invoice amount to InvoiceAnchor on fUSD", sent[0]!.to.toLowerCase() === TOKEN && approve.functionName === "approve" && (approve.args![0] as string).toLowerCase() === ANCHOR && approve.args![1] === 450_000_000n);
  const pay = decodeFunctionData({ abi: invoiceAnchorAbi, data: sent[1]!.data });
  check("second tx: pay(key) on InvoiceAnchor for this invoice, with no address argument", sent[1]!.to.toLowerCase() === ANCHOR && pay.functionName === "pay" && pay.args!.length === 1 && pay.args![0] === records[0]!.key);
  await page.getByText("Paid: Acme Supplies").waitFor({ timeout: 60000 });
  check("after payment the invoice re-verifies and shows Paid", true);

  // ---- privacy ----
  const secrets = [mePhrase, mePhrase.split(" ").slice(0, 4).join(" "), bytesToHex(meKeys.seal.mlkemSecretKey).slice(2, 66)];
  check("no recovery phrase or secret key in any network request", !secrets.some((s) => requests.some((b) => b.toLowerCase().includes(s.toLowerCase()))));
  check("no invoice plaintext was sent in any request (only downloads of ciphertext)", !requests.some((b) => /Logo design/.test(b)));
  check("no console or page errors", errors.length === 0, errors.join(" | "));
  await ctx.close();
} catch (e) {
  console.error("E2E crashed:", e);
  failures++;
} finally {
  await browser.close();
  server.httpServer.close();
  store.close();
  fs.rmSync(path.join(root, "dist-e2e-inbox"), { recursive: true, force: true });
  fs.rmSync(storeDir, { recursive: true, force: true });
}
console.log(failures ? `\nE2E: ${failures} FAILED` : "\nE2E: ALL PASSED");
process.exit(failures ? 1 : 0);
