import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWalletClient, http, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { deriveUnifiedAccount } from "@qorechain/sdk";
import { deriveBusinessKeys } from "truebill-envelope";
import { mldsa87 } from "@qorechain/pqc";
import { chainOf, type Net } from "./network.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const OUT_DIR = path.resolve(here, "../../contracts/out");
export const DEPLOYMENTS_DIR = path.resolve(here, "../deployments");

export interface Deployment {
  network: string;
  evmChainId: number;
  deployer: string;
  verifier: Address;
  /** "precompile" on testnet. "always-true-TEST-ONLY" exists only for local rehearsal: it accepts every signature. */
  verifierKind: "precompile" | "always-true-TEST-ONLY";
  registry: Address;
  anchor: Address;
  token: Address;
  tokenKind: "existing" | "mock-local";
  blocks: { verifier: string; registry: string; anchor: string };
  txs: { verifier: Hex; registry: Hex; anchor: Hex };
  deployedAt: string;
}

export function artifact(file: string, name: string): { abi: Abi; bytecode: Hex } {
  const p = path.join(OUT_DIR, `${file}.sol`, `${name}.json`);
  if (!fs.existsSync(p)) throw new Error(`Missing ${p}. Run: cd contracts && forge build`);
  const j = JSON.parse(fs.readFileSync(p, "utf8"));
  return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex };
}

export async function evmWallet(net: Net, mnemonic: string, index = 0) {
  const u = await deriveUnifiedAccount(mnemonic, index);
  const account = privateKeyToAccount(u.privateKey as Hex);
  return createWalletClient({ account, chain: chainOf(net), transport: http(net.rpc) });
}

type Wallet = Awaited<ReturnType<typeof evmWallet>>;

/** Sends with legacy fees (as the earlier forge runs did) and fails loudly if the transaction reverts. */
export async function sendTx(pub: PublicClient, wallet: Wallet, req: { address: Address; abi: Abi; functionName: string; args: readonly unknown[] }): Promise<Hex> {
  const gasPrice = await pub.getGasPrice();
  const hash = await wallet.writeContract({ ...req, type: "legacy", gasPrice, chain: wallet.chain, account: wallet.account! } as never);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${req.functionName} reverted (${hash})`);
  return hash;
}

async function deployOne(pub: PublicClient, wallet: Wallet, file: string, name: string, args: unknown[]) {
  const a = artifact(file, name);
  const gasPrice = await pub.getGasPrice();
  const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args, type: "legacy", gasPrice, chain: wallet.chain, account: wallet.account! } as never);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success" || !r.contractAddress) throw new Error(`deploying ${name} failed (${hash})`);
  const code = await pub.getCode({ address: r.contractAddress });
  if (!code || code === "0x") throw new Error(`${name} has no code at ${r.contractAddress}`);
  return { address: r.contractAddress, block: r.blockNumber.toString(), hash, abi: a.abi };
}

export async function deployContracts(net: Net, pub: PublicClient, deployerMnemonic: string, log: (s: string) => void = () => {}): Promise<Deployment> {
  const wallet = await evmWallet(net, deployerMnemonic);
  const deployer = wallet.account!.address;
  const local = !net.hasPrecompile;

  const verifier = local ? await deployOne(pub, wallet, "AlwaysTrueVerifier", "AlwaysTrueVerifier", []) : await deployOne(pub, wallet, "PrecompileVerifier", "PrecompileVerifier", []);
  log(`${local ? "AlwaysTrueVerifier (TEST ONLY)" : "PrecompileVerifier"}: ${verifier.address}`);
  const registry = await deployOne(pub, wallet, "BusinessRegistry", "BusinessRegistry", [verifier.address, deployer]);
  log(`BusinessRegistry: ${registry.address}`);

  let token: Address;
  let tokenKind: Deployment["tokenKind"];
  if (net.token) {
    token = net.token;
    tokenKind = "existing";
    const code = await pub.getCode({ address: token });
    if (!code || code === "0x") throw new Error(`The configured token ${token} has no code on this network.`);
  } else {
    token = (await deployOne(pub, wallet, "MockTokens", "MockERC20", [])).address;
    tokenKind = "mock-local";
    log(`mock fUSD (local only): ${token}`);
  }
  const anchor = await deployOne(pub, wallet, "InvoiceAnchor", "InvoiceAnchor", [registry.address, verifier.address, token]);
  log(`InvoiceAnchor: ${anchor.address}`);

  const d: Deployment = {
    network: net.name, evmChainId: net.evmChainId, deployer,
    verifier: verifier.address, verifierKind: local ? "always-true-TEST-ONLY" : "precompile",
    registry: registry.address, anchor: anchor.address, token, tokenKind,
    blocks: { verifier: verifier.block, registry: registry.block, anchor: anchor.block },
    txs: { verifier: verifier.hash, registry: registry.hash, anchor: anchor.hash },
    deployedAt: new Date().toISOString(),
  };
  fs.mkdirSync(DEPLOYMENTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(DEPLOYMENTS_DIR, `${net.name}.json`), JSON.stringify(d, null, 2) + "\n");
  return d;
}

export function loadDeployment(net: Net): Deployment {
  const f = path.join(DEPLOYMENTS_DIR, `${net.name}.json`);
  if (!fs.existsSync(f)) throw new Error(`No deployment for ${net.name}. Run: pnpm --filter truebill-deploy seed deploy --network ${net.name}`);
  return JSON.parse(fs.readFileSync(f, "utf8")) as Deployment;
}

const verifierAbi = [{ type: "function", name: "verify", stateMutability: "view", inputs: [{ type: "bytes" }, { type: "bytes" }, { type: "bytes" }], outputs: [{ type: "bool" }] }] as const;

/**
 * Proves the deployed verifier talks to the real precompile: a genuine ML-DSA-87 signature must verify and a
 * tampered one must not. A read-only call (no gas, no window needed).
 */
export async function smokeTestVerifier(pub: PublicClient, verifier: Address): Promise<{ accepts: boolean; rejectsTampered: boolean }> {
  const k = deriveBusinessKeys("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art");
  const msg = new Uint8Array(32).fill(7);
  const sig = mldsa87.sign(k.signing.secretKey, msg);
  const bad = Uint8Array.from(sig);
  bad[0] = bad[0]! ^ 1;
  const hex = (b: Uint8Array) => ("0x" + Buffer.from(b).toString("hex")) as Hex;
  const call = (s: Uint8Array) => pub.readContract({ address: verifier, abi: verifierAbi, functionName: "verify", args: [hex(k.signing.publicKey), hex(s), hex(msg)] });
  return { accepts: await call(sig), rejectsTampered: !(await call(bad)) };
}
