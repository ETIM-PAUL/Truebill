/**
 * Screen 7 (public verify) and the fresh-browser smoke test, in real headless Chrome, with NO wallet installed.
 * Fake chain answers registry/anchor reads. Real crypto: invoice files carry real ML-DSA-87 signatures.
 */
import { chromium, type Page } from "playwright-core";
import { build, preview } from "vite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bytesToHex, decodeFunctionData, encodeAbiParameters, encodeFunctionResult, keccak256, stringToBytes, type Hex } from "viem";
import { deriveBusinessKeys, generateBusinessMnemonic, invoiceHash, newNonce, sealInvoice, type Invoice } from "truebill-envelope";
import { businessRegistryAbi } from "../src/abi/businessRegistry";
import { invoiceAnchorAbi } from "../src/abi/invoiceAnchor";
import { buildInvoiceFile } from "../src/lib/publicVerify";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = "0x5555555555555555555555555555555555555555" as const;
const ANCHOR = "0x6666666666666666666666666666666666666666" as const;
const ACME = "0x1111111111111111111111111111111111111111" as const;
const CUSTOMER = "0x2222222222222222222222222222222222222222" as const;
const SCAMMER = "0x9999999999999999999999999999999999999999" as const;
const PAYOUT = "0x3333333333333333333333333333333333333333" as const;
const RPC = "https://evm-testnet.qore.host";
const ZERO = "0x0000000000000000000000000000000000000000" as const;

let failures = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`); if (!ok) failures++; };
async function rpc(method: string, params: unknown[] = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await r.json()) as { result?: Hex; error?: { message: string } };
}

const acme = deriveBusinessKeys(generateBusinessMnemonic());
const scam = deriveBusinessKeys(generateBusinessMnemonic());
const idKey = (issuer: string, id: string) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [issuer as Hex, keccak256(stringToBytes(id))]));

const mk = (id: string, total = "450"): Invoice => ({ version: "truebill/1", invoiceId: id, issuer: ACME, customer: CUSTOMER, issuedAt: "2026-11-26T10:00:00Z", dueAt: "2026-12-20T23:59:59Z", currency: "fUSD", lines: [{ description: "Logo design", qty: 1, unitPrice: total }], total, nonce: newNonce() });
const sign = (inv: Invoice, k = acme) => sealInvoice({ invoice: inv, issuerSigningKey: k.signing.secretKey, recipients: [{ mlkemPublicKey: k.seal.mlkemPublicKey }] });
const fileOf = (inv: Invoice, k = acme) => JSON.stringify(buildInvoiceFile(inv, sign(inv, k).signature));

interface Rec { key: Hex; issuer: string; customer: string; hash: Hex; amount: bigint; paidVia: number; disputed: boolean }
const recs = new Map<string, Rec>();
const addRec = (inv: Invoice, o: { issuer?: string; anchorOf?: Invoice; amount?: bigint; paidVia?: number } = {}) => {
  const issuer = o.issuer ?? ACME;
  const r: Rec = { key: idKey(issuer, inv.invoiceId), issuer, customer: CUSTOMER, hash: bytesToHex(invoiceHash(o.anchorOf ?? inv)), amount: o.amount ?? 450_000_000n, paidVia: o.paidVia ?? 0, disputed: false };
  recs.set(r.key, r);
  return r.key;
};

const genuine = mk("INV-GENUINE"); const kGenuine = addRec(genuine);
const paidInv = mk("INV-PAID"); const kPaid = addRec(paidInv, { paidVia: 1 });
const tampered = mk("INV-TAMP", "4500"); addRec(tampered, { anchorOf: mk("INV-TAMP", "450") });
const scamInv = mk("INV-SCAM"); addRec(scamInv, { issuer: SCAMMER });
const state = { acmePending: false };

const bizResult = (who: string) => {
  const empty = { name: "", mldsaPubKey: "0x", mlkemPubKey: "0x", payout: ZERO, pendingPayout: ZERO, effectiveAt: 0n, registeredAt: 0n, verifiedLevel: 0 } as const;
  const reg = (k: typeof acme, name: string, level = 0) => [{ ...empty, name, mldsaPubKey: bytesToHex(k.signing.publicKey), mlkemPubKey: bytesToHex(k.seal.mlkemPublicKey), payout: PAYOUT, registeredAt: 1n, verifiedLevel: level }, true, level > 0, false] as const;
  if (who === ACME) { const r = reg(acme, "Acme Supplies", 1); return [r[0], r[1], r[2], state.acmePending] as const; }
  if (who === SCAMMER) return reg(scam, "Totally Legit Ltd");
  return [empty, false, false, false] as const;
};

process.env.VITE_BUSINESS_REGISTRY = REGISTRY;
process.env.VITE_INVOICE_ANCHOR = ANCHOR;
await build({ root, logLevel: "error", build: { outDir: "dist-e2e-verify", emptyOutDir: true } });
const server = await preview({ root, build: { outDir: "dist-e2e-verify" }, preview: { port: 4186, strictPort: true } });
const URL = "http://localhost:4186/";
const chrome = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p): p is string => !!p && fs.existsSync(p));
if (!chrome) throw new Error("Chrome not found; set CHROME_PATH");
const browser = await chromium.launch({ executablePath: chrome, headless: true });

async function fakeChain(page: Page) {
  await page.route(RPC, async (route) => {
    const body = route.request().postDataJSON() as { id: number; method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[];
    const handle = async (req: { id: number; method: string; params: unknown[] }) => {
      const ok = (result: unknown) => ({ jsonrpc: "2.0", id: req.id, result });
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
            const r = recs.get(args![0] as string);
            const z = ("0x" + "00".repeat(32)) as Hex;
            const inv = r
              ? { issuer: r.issuer as Hex, customer: r.customer as Hex, invoiceHash: r.hash, amount: r.amount, anchoredAt: 1_700_000_000n, paidAt: 0n, disputed: r.disputed, paidVia: r.paidVia, paymentRef: z, disputeReason: z, ciphertextURI: "x" }
              : { issuer: ZERO, customer: ZERO, invoiceHash: z, amount: 0n, anchoredAt: 0n, paidAt: 0n, disputed: false, paidVia: 0, paymentRef: z, disputeReason: z, ciphertextURI: "" };
            return ok(encodeFunctionResult({ abi: invoiceAnchorAbi, functionName, result: inv }));
          }
        }
      }
      const live = await rpc(req.method, req.params as unknown[]);
      return { jsonrpc: "2.0", id: req.id, ...(live.error ? { error: live.error } : { result: live.result }) };
    };
    const out = Array.isArray(body) ? await Promise.all(body.map(handle)) : await handle(body);
    await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(out) });
  });
}

const newPage = async (viewport?: { width: number; height: number }) => {
  const ctx = await browser.newContext(viewport ? { viewport } : {});
  const page = await ctx.newPage();
  const errors: string[] = [];
  const failedRequests: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") { if (!/favicon/.test(m.text())) errors.push(`${m.type()}: ${m.text()}`); } });
  page.on("requestfailed", (r) => failedRequests.push(r.url()));
  await fakeChain(page);
  return { ctx, page, errors, failedRequests };
};

try {
  // ------------------------------------------------- public lookup by ID (no wallet at all)
  {
    const { ctx, page, errors } = await newPage();
    await page.goto(URL + "#/verify");
    await page.getByRole("heading", { name: "Verify an invoice" }).waitFor();
    check("the front door is the public Verify page, with no wallet needed", (await page.title()).startsWith("Verify an invoice"));
    check("Check is disabled until something is entered", await page.getByRole("button", { name: "Check", exact: true }).isDisabled());

    const lookup = async (v: string, id = "") => {
      await page.fill("#v-key", v); await page.fill("#v-id", id);
      await page.getByRole("button", { name: "Check", exact: true }).click();
    };
    await lookup(kGenuine);
    await page.getByTestId("verdict").waitFor({ timeout: 30000 });
    let t = await page.getByTestId("verdict").innerText();
    check("a recorded invoice shows green 'Recorded by <name>'", /Recorded by Acme Supplies/.test(t));
    check("and says plainly that it does NOT show the contents", /does not show what the invoice says/.test(t));
    check("it shows the verified-business badge, declared amount and status facts", (await page.getByText(/verified business/).count()) === 1 && (await page.getByText("450 fUSD").count()) === 1);
    check("it reveals no invoice contents (no line items, memo)", (await page.getByText("Logo design").count()) === 0);

    await lookup(ACME, "INV-GENUINE");
    await page.waitForFunction(() => /Recorded by Acme Supplies/.test(document.querySelector('[data-testid=verdict]')?.textContent ?? ""));
    check("issuer address + invoice ID finds the same invoice", true);

    await lookup(kPaid);
    await page.waitForFunction(() => /^Paid/.test((document.querySelector('[data-testid=verdict] .big') as HTMLElement | null)?.innerText ?? ""));
    check("a paid invoice shows a neutral Paid verdict", /Paid/.test(await page.getByTestId("verdict").innerText()));

    state.acmePending = true;
    await lookup(kGenuine);
    await page.waitForFunction(() => /Payout change pending/.test(document.querySelector('[data-testid=verdict]')?.textContent ?? ""));
    check("a pending payout change turns the public verdict amber", true);
    state.acmePending = false;

    await lookup("0x" + "cd".repeat(32));
    await page.waitForFunction(() => /No such invoice/.test(document.querySelector('[data-testid=verdict]')?.textContent ?? ""));
    check("an unknown key says 'No such invoice' in red with advice", /do not pay it until the sender confirms/.test(await page.getByTestId("verdict").innerText()));

    await lookup("hello");
    await page.getByText(/Paste an invoice key/).waitFor();
    check("junk input gets a plain-English error", true);

    await page.goto(`${URL}#/verify?key=${kGenuine}`);
    await page.reload();
    await page.getByTestId("verdict").waitFor({ timeout: 30000 });
    check("a shared link (#/verify?key=…) checks itself on arrival", /Recorded by Acme Supplies/.test(await page.getByTestId("verdict").innerText()));
    check("no console errors or warnings on the public page", errors.length === 0, errors.join(" | ").slice(0, 300));
    await ctx.close();
  }

  // ------------------------------------------------- public check of an invoice FILE
  {
    const { ctx, page, errors } = await newPage();
    await page.goto(URL + "#/verify");
    await page.getByRole("button", { name: "Check an invoice file" }).click();
    const run = async (text: string) => { await page.fill("#v-text", text); await page.getByRole("button", { name: "Check this file" }).click(); };

    await run(fileOf(genuine));
    await page.getByTestId("verdict").waitFor({ timeout: 60000 });
    const g = await page.getByTestId("verdict").innerText();
    check("a genuine file is 'Genuine: Acme Supplies'", /Genuine: Acme Supplies/.test(g));
    check("check 5 is shown as not checked (no recipient), not as a pass or a failure", (await page.locator("ul.checks li.skip").count()) === 1 && (await page.locator("ul.checks li.fail").count()) === 0 && (await page.locator("ul.checks li.pass").count()) === 5);
    check("the page says why 'addressed to you' is not checked", (await page.getByText(/does not know who you are/).count()) === 1);

    await run(fileOf(tampered));
    await page.waitForFunction(() => /Do not pay/.test(document.querySelector('[data-testid=verdict]')?.textContent ?? ""), null, { timeout: 60000 });
    check("a tampered file is red 'Do not pay' with the record mismatch named", (await page.getByText(/changed since/).count()) >= 1 && (await page.locator("ul.checks li.fail").count()) === 1);

    await run(fileOf(scamInv, scam));
    await page.waitForFunction(() => /Do not pay/.test(document.querySelector('[data-testid=verdict]')?.textContent ?? ""), null, { timeout: 60000 });
    const st = await page.getByTestId("verdict").innerText();
    check("an impersonation file is red and only 'Claims to be' the registered name", /Claims to be from Acme Supplies/.test(st) && (await page.locator("ul.checks li.fail").count()) >= 2);

    await run(fileOf(paidInv));
    await page.waitForFunction(() => /Genuine, already paid/.test(document.querySelector('[data-testid=verdict]')?.textContent ?? ""), null, { timeout: 60000 });
    check("a genuine paid invoice file is shown as 'already paid', not as a danger", true);

    await run("this is not an invoice");
    await page.getByText(/not valid JSON/).waitFor();
    check("garbage is refused with a plain message", true);
    await run(JSON.stringify({ format: "truebill-envelope/1", invoice: { ...genuine, payout: "0x" + "9".repeat(40) }, signature: "00" }));
    await page.getByText(/not valid/).first().waitFor();
    check("a file carrying a payout field is refused", true);

    // real file upload path
    const tmp = path.join(root, "dist-e2e-verify", "inv.json");
    fs.writeFileSync(tmp, fileOf(genuine));
    await page.setInputFiles("#v-file", tmp);
    await page.waitForFunction(() => /Genuine: Acme Supplies/.test(document.querySelector('[data-testid=verdict]')?.textContent ?? ""), null, { timeout: 60000 });
    check("uploading a file works the same as pasting it", true);
    check("no console errors or warnings while checking files", errors.length === 0, errors.join(" | ").slice(0, 300));
    await ctx.close();
  }

  // ------------------------------------------------- fresh browser: every screen, no wallet, no console errors
  {
    const { ctx, page, errors, failedRequests } = await newPage();
    await page.goto(URL + "#/verify");
    for (const [tab, heading] of [["Verify", "Verify an invoice"], ["Register", "Register your business"], ["New invoice", "New invoice"], ["Inbox", "Inbox"], ["Payout", "Payout settings"], ["Agent", "Agent"]] as const) {
      await page.getByRole("button", { name: tab, exact: true }).click();
      await page.getByRole("heading", { name: heading, exact: true }).waitFor({ timeout: 15000 });
      check(`fresh browser, no wallet: "${tab}" renders its screen`, (await page.title()).startsWith(heading));
    }
    await page.goto(`${URL}#/does-not-exist`);
    await page.getByRole("heading", { name: "Verify an invoice" }).waitFor();
    check("an unknown route falls back to the public Verify page", true);
    check("footer states the limit honestly", (await page.getByText(/cannot stop a real supplier who chooses to defraud you/).count()) === 1);
    check("no console errors or warnings across every screen", errors.length === 0, errors.join(" | ").slice(0, 400));
    check("no failed network requests besides the blocked ones", failedRequests.filter((u) => !u.includes("walletconnect") && !u.includes("relay")).length === 0, failedRequests.join(" ").slice(0, 200));
    await ctx.close();
  }

  // ------------------------------------------------- phone width
  {
    const { ctx, page } = await newPage({ width: 390, height: 844 });
    await page.goto(URL + "#/verify");
    await page.getByRole("heading", { name: "Verify an invoice" }).waitFor();
    check("phone width (390px): the sidebar collapses behind a Menu button", (await page.getByRole("button", { name: "Inbox", exact: true }).count()) === 0 || !(await page.getByRole("button", { name: "Inbox", exact: true }).isVisible()));
    for (const tab of ["Verify", "Register", "New invoice", "Inbox", "Payout", "Agent"]) {
      await page.getByRole("button", { name: "Menu" }).click();
      await page.getByRole("button", { name: tab, exact: true }).click();
      await page.waitForTimeout(150);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      check(`phone width (390px): "${tab}" has no horizontal scroll`, overflow <= 1, `overflow ${overflow}px`);
    }
    await ctx.close();
  }
} catch (e) {
  console.error("E2E crashed:", e);
  failures++;
} finally {
  await browser.close();
  server.httpServer.close();
  fs.rmSync(path.join(root, "dist-e2e-verify"), { recursive: true, force: true });
}
console.log(failures ? `\nE2E: ${failures} FAILED` : "\nE2E: ALL PASSED");
process.exit(failures ? 1 : 0);
