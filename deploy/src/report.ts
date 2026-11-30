import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deriveUnifiedAccount } from "@qorechain/sdk";
import type { SeedAccounts } from "./accounts.js";
import { DEPLOYMENTS_DIR, type Deployment } from "./deploy.js";
import { explorerAddress, explorerTx, type Net } from "./network.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "../..");

/** Public, committable list of every address in the demo (no secrets). Paste into the README. */
export function renderAddresses(net: Net, a: SeedAccounts, d: Deployment): string {
  const addr = (x: string) => `[\`${x}\`](${explorerAddress(net, x)})`;
  const tx = (h: string) => `[\`${h.slice(0, 10)}…\`](${explorerTx(net, h)})`;
  const lines = [
    `## Deployed addresses (${net.name}, EVM chain id ${d.evmChainId})`,
    "",
    "| Contract | Address | Deployed in |",
    "| --- | --- | --- |",
    `| BusinessRegistry | ${addr(d.registry)} | block ${d.blocks.registry}, tx ${tx(d.txs.registry)} |`,
    `| InvoiceAnchor | ${addr(d.anchor)} | block ${d.blocks.anchor}, tx ${tx(d.txs.anchor)} |`,
    `| PrecompileVerifier | ${addr(d.verifier)} | block ${d.blocks.verifier}, tx ${tx(d.txs.verifier)} |`,
    `| Payment token (${d.tokenKind === "existing" ? "fUSD" : "local mock"}) | ${addr(d.token)} | pre-existing |`,
    "",
    "| Demo account | Role | Address |",
    "| --- | --- | --- |",
    `| Deployer | deploys the contracts; attester for the verified badge | ${addr(a.deployer.evm)} |`,
    `| Acme Supplies | the genuine supplier | ${addr(a.acme.evm)} |`,
    `| Acme payout | the registered payout address (the only place Acme invoices are paid) | ${addr(a.acme.payoutEvm!)} |`,
    `| Globex Procurement | the customer; its AI agent pays from this account | ${addr(a.customer.evm)} |`,
    `| "Acme Supplies" (scammer) | a look-alike with the same display name and its own keys | ${addr(a.scammer.evm)} |`,
    "",
    d.verifierKind === "precompile"
      ? "The verifier calls QoreChain's `pqcVerify` precompile (0x…0a01), testnet only at the time of writing."
      : "**LOCAL REHEARSAL ONLY**: this deployment uses a test verifier that accepts every signature. Never publish it.",
    "",
  ];
  return lines.join("\n");
}

const START = "<!-- ADDRESSES:START -->";
const END = "<!-- ADDRESSES:END -->";

/** Replaces the block between the ADDRESSES markers in a README. Returns null when the markers are absent. */
export function patchReadme(readme: string, block: string): string | null {
  const i = readme.indexOf(START), j = readme.indexOf(END);
  if (i < 0 || j < i) return null;
  return `${readme.slice(0, i + START.length)}\n${block.trim()}\n${readme.slice(j)}`;
}

export function writeAddresses(net: Net, a: SeedAccounts, d: Deployment, patch = false): { file: string; readmePatched: boolean } {
  fs.mkdirSync(DEPLOYMENTS_DIR, { recursive: true });
  const file = path.join(DEPLOYMENTS_DIR, `ADDRESSES.${net.name}.md`);
  const md = renderAddresses(net, a, d);
  fs.writeFileSync(file, md);
  let readmePatched = false;
  if (patch) {
    if (d.verifierKind !== "precompile") throw new Error("Refusing to put a local/test deployment into the README.");
    const rf = path.join(ROOT, "README.md");
    const patched = fs.existsSync(rf) ? patchReadme(fs.readFileSync(rf, "utf8"), md.replace(/^## .*\n/, "")) : null;
    if (patched) { fs.writeFileSync(rf, patched); readmePatched = true; }
  }
  return { file, readmePatched };
}

export interface EnvOptions { storeUrl: string; force?: boolean; anthropicKey?: string }

/** Writes app/.env (public values) and agent/.env (contains the agent's private key and phrase: local only, gitignored). */
export async function writeEnvFiles(net: Net, a: SeedAccounts, d: Deployment, o: EnvOptions): Promise<{ app: string; agent: string }> {
  const appEnv = path.join(ROOT, "app/.env");
  const agentEnv = path.join(ROOT, "agent/.env");
  for (const f of [appEnv, agentEnv]) if (fs.existsSync(f) && !o.force) throw new Error(`${f} already exists (use --force to overwrite).`);
  fs.writeFileSync(appEnv, [
    `VITE_BUSINESS_REGISTRY=${d.registry}`, `VITE_INVOICE_ANCHOR=${d.anchor}`, `VITE_PAY_TOKEN=${d.token}`,
    `VITE_ANCHOR_FROM_BLOCK=${d.blocks.anchor}`, `VITE_STORE_URL=${o.storeUrl}`, `VITE_AGENT_URL=http://127.0.0.1:8788`, "",
  ].join("\n"));
  const cust = await deriveUnifiedAccount(a.customer.mnemonic, 0);
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex");
  fs.writeFileSync(agentEnv, [
    `RPC_URL=${net.rpc}`, `CHAIN_ID=${net.evmChainId}`, `BUSINESS_REGISTRY=${d.registry}`, `INVOICE_ANCHOR=${d.anchor}`, `PAY_TOKEN=${d.token}`,
    `AGENT_PRIVATE_KEY=${cust.privateKey}`, `AGENT_MNEMONIC=${a.customer.mnemonic}`, `AGENT_KEM_INDEX=0`, `FROM_BLOCK=${d.blocks.anchor}`,
    `STORE_ORIGINS=${new URL(o.storeUrl).origin}`, `POLL_SECONDS=10`,
    `AGENT_API_TOKEN=${token}`, `AGENT_API_PORT=8788`, `AGENT_API_ALLOW_ORIGIN=http://localhost:5173`,
    ...(o.anthropicKey ? [`ANTHROPIC_API_KEY=${o.anthropicKey}`] : []), "",
  ].join("\n"), { mode: 0o600 });
  return { app: appEnv, agent: agentEnv };
}
