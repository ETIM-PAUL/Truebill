import fs from "node:fs";
import { createPublicClient, createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { viemBusinessDirectory, viemChainReader } from "truebill-verify/viem";
import { createAgentApi } from "./api.js";
import { Agent } from "./agent.js";
import { chooseExplainer } from "./explainerChoice.js";
import { FilePolicy } from "./policy.js";
import { loadConfig } from "./config.js";
import { JsonlLog } from "./log.js";
import { FileState } from "./state.js";
import { WindowKeeper, noWindowKeeper } from "./window.js";
import { listCrossVmCalls, sendEvmCallsHybrid } from "truebill-native";

// agent/.env is read here (real environment variables win). Node >= 20.12.
const envFile = process.env.ENV_FILE ?? ".env";
if (fs.existsSync(envFile) && typeof process.loadEnvFile === "function") process.loadEnvFile(envFile);

const cfg = loadConfig();
const chain = defineChain({ id: cfg.chainId, name: "QoreChain testnet", nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpcUrl] } } });
const account = privateKeyToAccount(cfg.privateKey);
const publicClient = createPublicClient({ chain, transport: http(cfg.rpcUrl) });
const walletClient = createWalletClient({ account, chain, transport: http(cfg.rpcUrl) });

const policy = new FilePolicy(cfg.policyFile);
const state = new FileState(cfg.stateFile);
const { kind: explainerKind, explainer } = chooseExplainer(cfg);

const windowKeeper = cfg.autoWindow ? new WindowKeeper({ net: { rest: cfg.restUrl, cosmosChainId: cfg.cosmosChainId }, mnemonic: cfg.mnemonic }) : noWindowKeeper;

const net = { rest: cfg.restUrl, cosmosChainId: cfg.cosmosChainId };
const agent = new Agent({
  publicClient: publicClient as never, walletClient, address: account.address,
  crossVm: cfg.restUrl ? (contract, fromHeight) => listCrossVmCalls(net, contract, { fromHeight }) : undefined,
  pqSender: cfg.txLane === "pq" ? (calls) => sendEvmCallsHybrid(net, cfg.mnemonic, calls, { memo: "truebill agent payment" }) : undefined,
  keys: Agent.keysFromMnemonic(cfg.mnemonic, cfg.kemIndex),
  chain: viemChainReader(publicClient, cfg.registry, cfg.anchor, viemBusinessDirectory(publicClient, cfg.registry, cfg.fromBlock, cfg.restUrl ? (c, from) => listCrossVmCalls(net, c, { fromHeight: from }) : undefined)), anchor: cfg.anchor, token: cfg.token,
  log: new JsonlLog(cfg.logFile), state, policy, explainer,
  allowedStoreOrigins: cfg.storeOrigins, fromBlock: cfg.fromBlock, maxTotal: cfg.maxTotalUnits, dryRun: cfg.dryRun,
});

if (cfg.apiToken) {
  const api = createAgentApi({
    token: cfg.apiToken, logFile: cfg.logFile, policy, allowOrigin: cfg.apiAllowOrigin,
    status: () => {
      const items = Object.values(state.load().items);
      const count = (s: string) => items.filter((i) => i.status === s).length;
      return { address: account.address, dryRun: cfg.dryRun, explainer: explainerKind, lastBlock: state.load().lastBlock, paid: count("PAID"), held: count("HOLD"), rejected: count("REJECTED"), skipped: count("SKIPPED"), lane: cfg.txLane, window: windowKeeper.report() };
    },
  });
  api.listen(cfg.apiPort, cfg.apiHost, () => console.log(`Dashboard API on http://${cfg.apiHost}:${cfg.apiPort} (token required)`));
} else {
  console.log("AGENT_API_TOKEN not set: dashboard API is OFF.");
}
console.log(`TrueBill agent ${account.address}${cfg.dryRun ? " (DRY RUN: will not pay)" : ""}. Payments: ${cfg.txLane === "pq" ? "post-quantum signed (native lane)" : "classical EVM lane"}. Polling every ${cfg.pollSeconds}s. Ctrl+C to stop.`);
let stop = false;
process.on("SIGINT", () => { stop = true; });
process.on("SIGTERM", () => { stop = true; process.exit(0); }); // a host stopping the machine
while (!stop) {
  await windowKeeper.tick(); // keeps the EVM window open so the agent can always pay; never throws
  try {
    const s = await agent.runOnce();
    if (s.newInvoices || s.paid || s.rejected) console.log(`scan to block ${s.scannedTo}: ${s.newInvoices} new, ${s.paid} paid, ${s.held} held, ${s.rejected} rejected`);
  } catch (e) {
    console.error("poll failed (will retry):", e instanceof Error ? e.message : e);
  }
  await new Promise((r) => setTimeout(r, cfg.pollSeconds * 1000));
}
