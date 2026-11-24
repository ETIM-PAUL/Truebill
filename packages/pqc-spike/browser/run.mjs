// Builds the spike with Vite, serves it, and runs it in headless Chromium.
import { build, preview } from "vite";
import { chromium } from "playwright-core";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";

const root = path.dirname(fileURLToPath(import.meta.url));
await build({ configFile: path.join(root, "vite.config.ts"), logLevel: "warn" });
const server = await preview({ root, configFile: path.join(root, "vite.config.ts"), preview: { port: 4179 } });

const cache = path.join(process.env.HOME, "Library/Caches/ms-playwright");
const candidates = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ...(fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => d.startsWith("chromium-")).map((d) => path.join(cache, d, "chrome-mac/Chromium.app/Contents/MacOS/Chromium")) : []),
].filter((p) => p && fs.existsSync(p));
if (!candidates.length) throw new Error("no Chromium/Chrome found; set CHROME_PATH");

const browser = await chromium.launch({ executablePath: candidates[0], headless: true });
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
await page.goto("http://localhost:4179/");
await page.waitForFunction(() => window.__SPIKE__, null, { timeout: 60000 });
const res = await page.evaluate(() => window.__SPIKE__);
console.log("browser:", await browser.version(), "| runSpike ms:", Math.round(res.ms ?? -1));
console.log(JSON.stringify(res.report ?? res, null, 2));
await browser.close();
server.httpServer.close();

const r = res.report;
const pass = res.ok && !errors.length && r.signatureOk && r.tamperedSignatureRejected && r.wrongKeyRejected && r.kemRawRoundTrip && r.customerOpened && r.issuerOpened && r.thirdPartyRejected && r.tamperedEnvelopeRejected && r.pubKeyBytes === 2592 && r.sigBytes === 4627;
if (errors.length) console.error("console/page errors:", errors);
console.log(pass ? "BROWSER SPIKE: PASS" : "BROWSER SPIKE: FAIL");
process.exit(pass ? 0 : 1);
