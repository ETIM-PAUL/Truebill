import { createPublicClient, createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { viemChainReader } from "truebill-verify/viem";
import { Agent } from "./agent.js";
import { loadConfig } from "./config.js";
import { JsonlLog } from "./log.js";
import { FileState } from "./state.js";

const cfg = loadConfig();
const chain = defineChain({ id: cfg.chainId, name: "QoreChain testnet", nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpcUrl] } } });
const account = privateKeyToAccount(cfg.privateKey);
const publicClient = createPublicClient({ chain, transport: http(cfg.rpcUrl) });
const walletClient = createWalletClient({ account, chain, transport: http(cfg.rpcUrl) });

const agent = new Agent({
  publicClient: publicClient as never, walletClient, address: account.address,
  keys: Agent.keysFromMnemonic(cfg.mnemonic, cfg.kemIndex),
  chain: viemChainReader(publicClient, cfg.registry, cfg.anchor), anchor: cfg.anchor, token: cfg.token,
  log: new JsonlLog(cfg.logFile), state: new FileState(cfg.stateFile),
  fromBlock: cfg.fromBlock, maxTotal: cfg.maxTotalUnits, dryRun: cfg.dryRun,
});

console.log(`TrueBill agent ${account.address}${cfg.dryRun ? " (DRY RUN: will not pay)" : ""}. Polling every ${cfg.pollSeconds}s. Ctrl+C to stop.`);
let stop = false;
process.on("SIGINT", () => { stop = true; });
while (!stop) {
  try {
    const s = await agent.runOnce();
    if (s.newInvoices || s.paid || s.rejected) console.log(`scan to block ${s.scannedTo}: ${s.newInvoices} new, ${s.paid} paid, ${s.held} held, ${s.rejected} rejected`);
  } catch (e) {
    console.error("poll failed (will retry):", e instanceof Error ? e.message : e);
  }
  await new Promise((r) => setTimeout(r, cfg.pollSeconds * 1000));
}
