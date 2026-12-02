import { fmtQor, fmtUsd, accountStatus, whatsMissing } from "./chain.js";
import { ROLES, generateAccounts, loadAccounts, publicSummary, saveAccounts } from "./accounts.js";
import { deployContracts, loadDeployment, smokeTestVerifier } from "./deploy.js";
import { createTestClient, http, parseEther, type Address } from "viem";
import { NETWORKS, chainOf, explorerAddress, explorerTx, publicClientOf, type NetworkName } from "./network.js";
import { convertCoinToErc20, prepareAccount, sendCoin, sendQor } from "./native.js";
import { writeAddresses, writeEnvFiles } from "./report.js";
import { attest, proofFileFor, proofUrl, parseDomain, revoke } from "./attest.js";
import { fundCustomerLocal, sendDemoInvoice, seedBusinesses, type InvoiceKind } from "./seed.js";

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name: string) => rest.includes(`--${name}`);
const opt = (name: string, def?: string) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : def; };
const networkName = (opt("network", "testnet") as NetworkName);
const net = NETWORKS[networkName];
if (!net) throw new Error(`Unknown network "${networkName}" (testnet | local)`);
const storeUrl = (opt("store-url", "http://localhost:8787") as string).replace(/\/+$/, "");
const say = (s: string) => console.log(s);

const HELP = `TrueBill deploy toolkit

  pnpm --filter truebill-deploy seed <command> [--network testnet|local]

  keys                  Generate the demo accounts (deployer, acme, customer, scammer). Prints addresses to fund. Secrets stay in deploy/.seed/.
  status                Show each account's QOR, fUSD, PQC key and EVM window, and what is still missing.
  prepare [--dry-run] [--role deployer|acme|customer|scammer]   For each (or one) funded account: register its ML-DSA key and open an EVM window (native lane). Idempotent.
  distribute [--qor 5] [--fusd 500] [--fusd-only]   Send QOR (and optionally fUSD, to the customer) from the funded deployer (native lane).
  convert --role R --amount N   Convert N fUSD held as a native coin into ERC-20 fUSD (contracts only see the ERC-20 balance).
  deploy                Deploy PrecompileVerifier, BusinessRegistry, InvoiceAnchor; prove the verifier against the real precompile.
  seed                  Register Acme Supplies, the customer and the look-alike scammer on chain.
  invoice <kind> [--amount 25.00]   Send a demo invoice to the customer: genuine | scam | tampered | namesake. Needs --store-url.
  proof <role|0xAddress> <domain>   Print the file a business must publish at https://<domain>/.well-known/truebill.json to prove it controls the domain.
  attest <role|0xAddress> <domain>  (attester only) Fetch that file and, if it names the business, set its verified badge on chain.
  unverify <role|0xAddress>         (attester only) Remove a business's verified badge.
  addresses [--readme]  Write deploy/deployments/ADDRESSES.<network>.md; with --readme also fill the address block in README.md (testnet only).
  fund                  LOCAL ONLY: give the demo accounts native balance on an anvil chain (stands in for the faucet).
  env [--force]         Write app/.env and agent/.env from the deployment (agent/.env holds secrets; gitignored).
`;

async function main() {
  const pub = publicClientOf(net);
  if (!cmd || cmd === "help" || cmd === "--help") return say(HELP);

  if (cmd === "keys") {
    const accounts = await generateAccounts();
    const f = saveAccounts(networkName, accounts, flag("force"));
    say(`Saved secrets to ${f} (owner-only, gitignored). BACK THIS FILE UP: it holds the phrases for every demo account.\n`);
    say(`Fund these addresses from the faucet (QOR and fUSD), then run: seed status`);
    for (const r of publicSummary(accounts)) say(`  ${r.role.padEnd(9)} ${r.evm}   ${r.cosmos}`);
    say(`\nFaucet: https://dashboard.qorechain.io/faucet (once per 24h per account). The deployer needs the most QOR; the customer needs fUSD to pay invoices.`);
    return;
  }

  const accounts = await loadAccounts(networkName);

  if (cmd === "fund") {
    if (net.name !== "local") throw new Error("`fund` is for the local anvil chain only. On testnet, claim from the faucet.");
    const t = createTestClient({ chain: chainOf(net), mode: "anvil", transport: http(net.rpc) });
    for (const r of ROLES) await t.setBalance({ address: accounts[r].evm as Address, value: parseEther("100") });
    say("Gave every demo account 100 native tokens on the local chain.");
    return;
  }

  if (cmd === "status") {
    let ready = true;
    for (const r of ROLES) {
      const a = accounts[r];
      const s = await accountStatus(net, pub, net.token, a);
      const missing = whatsMissing(net, s);
      if (missing.length) ready = false;
      say(`${r.padEnd(9)} ${a.evm}  QOR ${fmtQor(s.qor)}  fUSD ${fmtUsd(s.fusd)}  PQC key ${s.pqcRegistered ?? "n/a"}  window ${s.window ? (s.window.live ? `live (${s.window.remainingTxs} txs)` : "none") : "n/a"}`);
      for (const m of missing) say(`           - ${m}`);
      for (const n of s.notes) say(`           note: ${n}`);
    }
    say(ready ? "\nAll accounts are ready." : "\nNot ready yet. Fund the accounts, then run: seed prepare");
    return;
  }

  if (cmd === "prepare") {
    const only = opt("role");
    if (only && !(ROLES as readonly string[]).includes(only)) throw new Error(`--role must be one of: ${ROLES.join(", ")}`);
    for (const r of ROLES.filter((x) => !only || x === only)) {
      say(`\n${r} (${accounts[r].cosmos})`);
      try {
        const res = await prepareAccount(net, accounts[r].mnemonic, { dryRun: flag("dry-run"), log: say });
        say(`  key: ${res.registered}, window: ${res.window}`);
      } catch (e) {
        say(`  FAILED: ${e instanceof Error ? e.message : e}`);
        process.exitCode = 1;
      }
    }
    return;
  }

  if (cmd === "distribute") {
    // Moves QOR from the funded deployer to the other demo accounts (native lane, hybrid-signed).
    if (!net.rest) throw new Error("distribute is for testnet");
    const qor = BigInt(Math.round(Number(opt("qor", "5")) * 1e6)); // uqor
    const targets = ROLES.filter((r) => r !== "deployer").map((r) => accounts[r].cosmos);
    if (!flag("fusd-only")) await sendQor(net, accounts.deployer.mnemonic, targets, qor, fetch, say);
    const fusd = Number(opt("fusd", "0"));
    if (fusd > 0) {
      // fUSD held by the deployer as a native coin goes to the customer as a native coin; the customer then runs `convert`.
      await sendCoin(net, accounts.deployer.mnemonic, [accounts.customer.cosmos], BigInt(Math.round(fusd * 1e6)), `erc20:${net.token}`, fetch, say);
      say(`Now run: convert --role customer --amount ${fusd}`);
    }
    return;
  }

  if (cmd === "convert") {
    // Turns a bank coin (what a native send of fUSD delivers) into the ERC-20 balance contracts can use.
    if (!net.rest || !net.token) throw new Error("convert is for testnet");
    const role = (opt("role", "deployer") as (typeof ROLES)[number]);
    const amount = BigInt(Math.round(Number(opt("amount", "0")) * 1e6));
    if (amount <= 0n) throw new Error("Usage: convert --role <role> --amount <fUSD> (the account must hold that much fUSD as a native coin)");
    const r = await convertCoinToErc20(net, accounts[role].mnemonic, `erc20:${net.token}`, amount);
    say(`converted ${fmtUsd(amount)} fUSD to ERC-20 for ${role} (${r.txHash})`);
    return;
  }

  if (cmd === "deploy") {
    const d = await deployContracts(net, pub, accounts.deployer.mnemonic, say);
    if (net.hasPrecompile) {
      const t = await smokeTestVerifier(pub, d.verifier);
      say(`verifier vs the real precompile: genuine signature accepted = ${t.accepts}, tampered rejected = ${t.rejectsTampered}`);
      if (!t.accepts || !t.rejectsTampered) throw new Error("The deployed verifier did not behave correctly against the precompile. Do not use this deployment.");
    }
    say(`\nSaved deploy/deployments/${net.name}.json. Next: seed seed`);
    return;
  }

  const d = loadDeployment(net);
  const ctx = { pub, net, accounts, dep: d, storeUrl, log: say };

  if (cmd === "seed") {
    const r = await seedBusinesses(ctx);
    if (d.tokenKind === "mock-local") await fundCustomerLocal(ctx, 1_000_000_000n);
    say(`\nDone: ${Object.entries(r).map(([k, v]) => `${k} ${v.account}`).join(", ")}`);
    return;
  }

  if (cmd === "invoice") {
    const kind = rest[0] as InvoiceKind;
    if (!["genuine", "scam", "tampered", "namesake"].includes(kind)) throw new Error("Usage: invoice <genuine|scam|tampered|namesake> [--amount 25.00]");
    const sent = await sendDemoInvoice(ctx, kind, opt("amount", "25.00"));
    say(`Sent ${sent.kind} invoice ${sent.invoiceId}\n  envelope ${sent.uri}\n  anchor tx ${explorerTx(net, sent.anchorTx)}`);
    return;
  }

  if (cmd === "proof" || cmd === "attest" || cmd === "unverify") {
    const who = rest[0];
    if (!who || (cmd !== "unverify" && !rest[1])) throw new Error(`Usage: ${cmd} <role|0xAddress>${cmd === "unverify" ? "" : " <domain>"}`);
    const account = ((ROLES as readonly string[]).includes(who) ? accounts[who as (typeof ROLES)[number]].evm : who) as Address;
    if (!/^0x[0-9a-fA-F]{40}$/.test(account)) throw new Error(`"${who}" is not a role or a full 0x address.`);
    const actx = { pub, net, dep: d, attesterMnemonic: accounts.deployer.mnemonic, log: say };
    if (cmd === "proof") {
      const domain = parseDomain(rest[1]!);
      say(`Publish this at ${proofUrl(domain)} (served over HTTPS, no redirects):\n\n${proofFileFor({ chainId: d.evmChainId, registry: d.registry, account })}`);
    } else if (cmd === "attest") {
      const a = await attest(actx, account, rest[1]!);
      say(`  tx ${explorerTx(net, a.txHash as never)}\n  recorded in deploy/deployments/attestations.${net.name}.json`);
    } else {
      say(`Badge removed. tx ${explorerTx(net, await revoke(actx, account))}`);
    }
    return;
  }

  if (cmd === "addresses") {
    const r = writeAddresses(net, accounts, d, flag("readme"));
    say(`Wrote ${r.file}${flag("readme") ? (r.readmePatched ? "\nUpdated the address block in README.md" : "\nREADME.md has no ADDRESSES markers; nothing patched") : ""}`);
    return;
  }

  if (cmd === "env") {
    const f = await writeEnvFiles(net, accounts, d, { storeUrl, force: flag("force"), anthropicKey: process.env.ANTHROPIC_API_KEY });
    say(`Wrote ${f.app}\nWrote ${f.agent} (contains secrets; gitignored)`);
    say(`Dashboard token is in agent/.env as AGENT_API_TOKEN. Explorer: ${explorerAddress(net, d.registry)}`);
    return;
  }

  say(HELP);
  process.exitCode = 1;
}

main().catch((e) => { console.error(`\nError: ${e instanceof Error ? e.message : e}`); process.exit(1); });
