/**
 * Screen 6 (agent dashboard) end-to-end, in real headless Chrome, against the REAL agent API
 * (agent/src/api.ts) serving a realistic decision log and policy file.
 */
import { chromium } from "playwright-core";
import { build, preview } from "vite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { createAgentApi } from "../../agent/src/api";
import { FilePolicy } from "../../agent/src/policy";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`); if (!ok) failures++; };

const TOKEN = "dashboard-test-token-1234";
const ACME = "0x1111111111111111111111111111111111111111";
const GLOBEX = "0x9999999999999999999999999999999999999999";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-e2e-agent-"));
const logFile = path.join(dir, "decisions.jsonl");
const policyFile = path.join(dir, "policy.json");
const entries = [
  { ts: "2026-11-30T09:00:00Z", key: "0xaa", invoiceId: "INV-1001", issuer: ACME, issuerName: "Acme Supplies", total: "450", currency: "fUSD", action: "PAY", reasons: ["All six checks passed; paid to the registry payout address."], txHash: "0x" + "ab".repeat(32), explanation: { text: "Paid 450 fUSD to Acme Supplies' registered payout address.", source: "template" } },
  { ts: "2026-11-30T09:05:00Z", key: "0xbb", invoiceId: "INV-1002", issuer: ACME, issuerName: "Acme Supplies", total: "450", currency: "fUSD", action: "REJECT", reasons: ["Signature is genuine: The signature does not match this invoice and the sender's registered key. It was not signed by this business, or it was altered."], explanation: { text: "This invoice claims to be from Acme Supplies, but it was signed by a different key than Acme's registered one. Do not pay it; contact Acme on a number you already trust.", source: "llm" } },
  { ts: "2026-11-30T09:10:00Z", key: "0xcc", invoiceId: "INV-2001", issuer: GLOBEX, issuerName: "Globex Ltd", total: "80", currency: "fUSD", action: "HOLD", reasons: ["Globex Ltd is a genuine registered sender, but it is not on your approved list. Approve the sender to let the agent pay it."], explanation: { text: "On hold: Globex Ltd is genuine but you have not approved them yet.", source: "template" } },
  { ts: "2026-11-30T09:15:00Z", key: "0xdd", action: "SKIP", reasons: ["Envelope was not sealed to the agent's key."], explanation: { text: "Skipped.", source: "template" } },
];
fs.writeFileSync(logFile, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
const policyStore = new FilePolicy(policyFile);
policyStore.set({ requireAllowlist: true, allowlist: [ACME] });

const api = createAgentApi({
  token: TOKEN, logFile, policy: policyStore, allowOrigin: "http://localhost:4185",
  status: () => ({ address: "0x2222222222222222222222222222222222222222", dryRun: false, explainer: "claude", lastBlock: "123", paid: 1, held: 1, rejected: 1, skipped: 1 }),
});
await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
const API = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;

process.env.VITE_AGENT_URL = API;
await build({ root, logLevel: "error", build: { outDir: "dist-e2e-agent", emptyOutDir: true } });
const server = await preview({ root, build: { outDir: "dist-e2e-agent" }, preview: { port: 4185, strictPort: true } });
const chrome = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p): p is string => !!p && fs.existsSync(p));
if (!chrome) throw new Error("Chrome not found; set CHROME_PATH");
const browser = await chromium.launch({ executablePath: chrome, headless: true });

try {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|favicon|403|404|401|aborted/.test(m.text())) errors.push(m.text()); });
  await page.goto("http://localhost:4185/");
  await page.getByRole("button", { name: "Agent" }).click();

  // ---- connection ----
  check("the agent address is prefilled from config", (await page.inputValue("#agent-url")) === API);
  check("Connect is disabled until a plausible token is entered", await page.getByRole("button", { name: "Connect" }).isDisabled());
  await page.fill("#agent-token", "wrong-token-wrong-token");
  await page.getByRole("button", { name: "Connect" }).click();
  await page.getByText(/token was not accepted/).waitFor({ timeout: 15000 });
  check("a wrong token is refused with a plain message and stays on the connect screen", (await page.locator("#agent-token").count()) === 1);
  await page.fill("#agent-token", TOKEN);
  await page.getByRole("button", { name: "Connect" }).click();
  await page.getByText("Agent status").waitFor({ timeout: 15000 });
  await page.getByText("Written by Claude").waitFor({ timeout: 15000 });
  check("status shows mode, explainer and totals", (await page.getByText("Written by Claude").count()) === 1 && (await page.getByText(/1 paid · 1 on hold · 1 rejected · 1 skipped/).count()) === 1);

  // ---- the money shot: scam rejected and explained ----
  const reject = page.locator('li.decision[data-action="REJECT"]');
  await reject.waitFor();
  const rt = await reject.innerText();
  check("the scam invoice shows as Rejected and only CLAIMS to be Acme", /Rejected/.test(rt) && /Claims to be Acme Supplies/.test(rt), rt.replace(/\n/g, " | ").slice(0, 120));
  check("it explains why in plain English", /signed by a different key/.test(rt) && /Do not pay it/.test(rt));
  check("it labels AI text as a summary, not the decision", /AI summary\. The decision itself comes from the six checks\./.test(rt));
  await reject.locator("summary").click();
  check("the checker's own reason is available under 'Why'", (await reject.getByText(/does not match this invoice and the sender's registered key/).count()) === 1);
  check("a rejected invoice offers no approve button", (await reject.getByRole("button").count()) === 0);

  const paid = page.locator('li.decision[data-action="PAY"]');
  check("the paid invoice links to its transaction", (await paid.locator("a").getAttribute("href"))?.endsWith("ab".repeat(32)) === true);
  check("newest decision is listed first", (await page.locator("li.decision").first().getAttribute("data-action")) === "SKIP");

  // ---- approving a held sender writes the policy ----
  const hold = page.locator('li.decision[data-action="HOLD"]');
  await hold.getByRole("button", { name: "Approve this sender" }).click();
  await page.getByText(/Saved\. The agent applies it/).waitFor();
  const afterApprove = JSON.parse(fs.readFileSync(policyFile, "utf8"));
  check("approving Globex adds exactly that sender to the allowlist on disk", afterApprove.allowlist.length === 2 && afterApprove.allowlist.includes(GLOBEX) && afterApprove.allowlist.includes(ACME));

  // ---- editing limits ----
  check("the policy form reflects the saved policy", await page.getByRole("checkbox").isChecked());
  const save = page.getByRole("button", { name: "Save limits" });
  check("Save is disabled until something changes", await save.isDisabled());
  await page.fill("#daily", "250");
  await page.fill("#maxper", "100.50");
  await page.getByRole("button", { name: `Remove ${ACME}` }).click();
  await save.click();
  await page.waitForFunction(() => document.body.innerText.includes("Saved. The agent applies it"));
  const saved = JSON.parse(fs.readFileSync(policyFile, "utf8"));
  check("limits and removal are saved on disk, normalised", saved.dailyCap === "250" && saved.maxPerInvoice === "100.5" && saved.allowlist.length === 1 && saved.allowlist[0] === GLOBEX && saved.requireAllowlist === true);

  await page.fill("#daily", "-5");
  await save.click();
  await page.getByText(/dailyCap|more than zero|decimal/i).first().waitFor({ timeout: 15000 });
  check("an invalid cap is rejected by the agent with a readable message", true);
  check("and the saved policy on disk is unchanged", JSON.parse(fs.readFileSync(policyFile, "utf8")).dailyCap === "250");

  const add = page.getByRole("button", { name: "Add", exact: true });
  await page.fill("#newsender", "0x123");
  check("a malformed sender address cannot be added", await add.isDisabled());

  check("no console or page errors", errors.length === 0, errors.join(" | "));
  await ctx.close();
} catch (e) {
  console.error("E2E crashed:", e);
  failures++;
} finally {
  await browser.close();
  server.httpServer.close();
  api.close();
  fs.rmSync(path.join(root, "dist-e2e-agent"), { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\nE2E: ${failures} FAILED` : "\nE2E: ALL PASSED");
process.exit(failures ? 1 : 0);
