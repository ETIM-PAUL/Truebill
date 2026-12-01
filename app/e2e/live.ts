/**
 * READ-ONLY check of the running app against the LIVE QoreChain testnet contracts (no transactions are sent).
 * Needs: `pnpm --filter truebill-app dev` running, app/.env pointing at the deployment, the envelope store on
 * localhost:8787, and deploy/.seed/accounts.testnet.json (the customer's phrase is typed into the page locally).
 * A mock wallet reports the customer's address so the Inbox can read; it cannot sign, so Pay is never clicked.
 */
import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const accounts = JSON.parse(fs.readFileSync(path.resolve(here, "../../deploy/.seed/accounts.testnet.json"), "utf8"));
const CUSTOMER = "0x7e375baC5E5243211312A23b7BD1095Db574D69E";
const ACME = "0x4DEbee2CF613BEC051fDC26b6A5F7D1997032b8B";
const SCAMMER = "0x2Eb586FF0Afe3f1d1ac27fA70A0B4fDc64A58388";
const ids = JSON.parse(`[${fs.readFileSync(path.resolve(here, "../../agent/decisions.jsonl"), "utf8").trim().split("\n").join(",")}]`) as { invoiceId: string; action: string }[];
const [genuineId, scamId, tamperedId] = ids.map((d) => d.invoiceId);
const SHOTS = process.env.SHOTS ?? "/tmp/live-shots";
const URL = process.env.APP_URL ?? "http://localhost:5173/";

let failures = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`); if (!ok) failures++; };

const chrome = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p): p is string => !!p && fs.existsSync(p));
if (!chrome) throw new Error("Chrome not found");
const browser = await chromium.launch({ executablePath: chrome, headless: true });
const mockWallet = `(() => { const l = {}; window.ethereum = { isMetaMask: true, request: async ({ method }) => { switch (method) {
  case 'eth_requestAccounts': case 'eth_accounts': return ['${CUSTOMER}'];
  case 'eth_chainId': return '0x2648'; case 'net_version': return '9800'; case 'wallet_switchEthereumChain': return null;
  case 'wallet_getPermissions': case 'wallet_requestPermissions': return [{ parentCapability: 'eth_accounts' }];
  default: throw Object.assign(new Error('read-only mock wallet: ' + method + ' not supported'), { code: 4200 }); } },
  on: (e, f) => { (l[e] ||= []).push(f); }, removeListener: (e, f) => { l[e] = (l[e] || []).filter((x) => x !== f); } }; })();`;

try {
  // ---------- public Verify page, real chain, no wallet
  {
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => { if ((m.type() === "error" || m.type() === "warning") && !/favicon/.test(m.text())) errors.push(`${m.type()}: ${m.text()}`); });
    await page.goto(URL + "#/verify");
    await page.getByRole("heading", { name: "Verify an invoice" }).waitFor({ timeout: 30000 });
    const lookup = async (issuer: string, id: string, expect: RegExp) => {
      await page.fill("#v-key", issuer); await page.fill("#v-id", id);
      await page.getByRole("button", { name: "Check", exact: true }).click();
      await page.waitForFunction((src) => new RegExp(src).test(document.querySelector("[data-testid=verdict]")?.textContent ?? ""), expect.source, { timeout: 60000 });
      return page.getByTestId("verdict").innerText();
    };
    let t = await lookup(ACME, genuineId!, /^✓? ?Paid|Paid/);
    check("LIVE: the genuine invoice (paid by the agent) shows as Paid", /Paid/.test(t), t.replace(/\n/g, " | ").slice(0, 120));
    await page.screenshot({ path: `${SHOTS}/verify-paid.png` });
    t = await lookup(ACME, tamperedId!, /Recorded by Acme Supplies/);
    check("LIVE: the unpaid tampered invoice is 'Recorded by Acme Supplies' (the chain cannot tell it was altered; the recipient's check can)", /Recorded by Acme Supplies/.test(t));
    t = await lookup(SCAMMER, scamId!, /Recorded by/);
    check("LIVE: the look-alike's invoice shows its OWN address, so the shown address differs from Acme's", /Recorded by Acme Supplies/.test(t) && (await page.getByText(/0x2Eb586/).count()) >= 1);
    await page.screenshot({ path: `${SHOTS}/verify-lookalike.png` });
    t = await lookup(ACME, "INV-DOES-NOT-EXIST", /No such invoice/);
    check("LIVE: an unknown invoice is 'No such invoice'", /No such invoice/.test(t));
    check("no console errors or warnings on the live public page", errors.length === 0, errors.join(" | ").slice(0, 300));
    await ctx.close();
  }

  // ---------- Inbox as the customer, real chain, real store, real decryption
  {
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 1000 } });
    const page = await ctx.newPage();
    await page.addInitScript(mockWallet);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => { if ((m.type() === "error" || m.type() === "warning") && !/favicon|Failed to load resource/.test(m.text())) errors.push(`${m.type()}: ${m.text()}`); });
    await page.goto(URL + "#/inbox");
    const connectBtn = page.getByRole("button", { name: /connect wallet/i }).first();
    const connected = page.getByText(/0x7e…D69E/i);
    await Promise.race([connectBtn.waitFor({ timeout: 20000 }).catch(() => {}), connected.waitFor({ timeout: 20000 }).catch(() => {})]);
    if (await connectBtn.isVisible().catch(() => false)) { await connectBtn.click(); await page.getByText(/browser wallet|metamask/i).first().click(); }
    await connected.first().waitFor({ timeout: 20000 });
    await page.fill("#inbox-phrase", accounts.customer.mnemonic);
    await page.getByLabel(`Open invoice ${genuineId}`).waitFor({ timeout: 120000 });
    await page.getByLabel(`Open invoice ${tamperedId}`).waitFor({ timeout: 120000 });
    const row = (id: string) => page.getByLabel(`Open invoice ${id}`);
    const g = await row(genuineId!).innerText();
    const s = await row(scamId!).innerText();
    const tt = await row(tamperedId!).innerText();
    check("LIVE inbox: genuine invoice (already paid by the agent) shows as Paid, with Acme's name", /Acme Supplies/.test(g) && /Paid/.test(g), g.replace(/\n/g, " | "));
    check("LIVE inbox: scam invoice is red and only 'Claims to be Acme Supplies'", /Claims to be Acme Supplies/.test(s) && /✕/.test(s), s.replace(/\n/g, " | "));
    check("LIVE inbox: tampered invoice is red", /✕/.test(tt), tt.replace(/\n/g, " | "));
    await page.screenshot({ path: `${SHOTS}/inbox.png`, fullPage: true });
    await row(scamId!).click();
    await page.locator(".verdict.red").waitFor();
    check("LIVE detail (scam): 'Do not pay', Pay disabled", await page.getByRole("button", { name: /Pay \(disabled/ }).isDisabled());
    await page.screenshot({ path: `${SHOTS}/detail-scam.png`, fullPage: true });
    await page.getByRole("button", { name: /Back to inbox/ }).click();
    await row(genuineId!).click();
    await page.locator(".verdict").first().waitFor();
    await page.screenshot({ path: `${SHOTS}/detail-genuine.png`, fullPage: true });
    check("no console errors or warnings on the live inbox", errors.length === 0, errors.join(" | ").slice(0, 400));
    await ctx.close();
  }
} catch (e) {
  console.error("LIVE check crashed:", e instanceof Error ? e.message.slice(0, 400) : e);
  failures++;
} finally {
  await browser.close();
}
console.log(failures ? `\nLIVE: ${failures} FAILED` : "\nLIVE: ALL PASSED");
process.exit(failures ? 1 : 0);
