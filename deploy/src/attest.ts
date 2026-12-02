import fs from "node:fs";
import path from "node:path";
import { type Address, type Hex, type PublicClient } from "viem";
import { artifact, evmWallet, sendTx, DEPLOYMENTS_DIR, type Deployment } from "./deploy.js";

/**
 * Domain-proof attestation: how a business earns the "verified" badge.
 *
 * The business publishes https://<its domain>/.well-known/truebill.json naming its chain, the registry and its
 * address. Only someone who controls the domain can publish that file, so a copycat registered under the same
 * display name cannot produce it for the same domain. The attester checks the file, then calls
 * BusinessRegistry.setVerified(account, 1). Level 1 therefore means "controls this domain", not "audited".
 */

export interface DomainProofSpec {
  chainId: number;
  registry: string;
  account: string;
}

export const VERIFIED_DOMAIN = 1;

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Accepts "acme.com" or "https://Acme.com/" and returns the bare lowercase host; rejects paths, ports, IPs and single-label hosts. */
export function parseDomain(input: string): string {
  const raw = input.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (!HOST.test(raw)) throw new Error(`"${input}" is not a domain name like acme.com (no path, port or IP address).`);
  return raw;
}

export const proofUrl = (domain: string) => `https://${domain}/.well-known/truebill.json`;

/** What the business must publish. */
export function proofFileFor(spec: DomainProofSpec): string {
  return JSON.stringify({ truebill: { chainId: spec.chainId, registry: spec.registry.toLowerCase(), account: spec.account.toLowerCase() } }, null, 2);
}

/** Checks a downloaded proof file against what the chain says. Returns null when it proves control, otherwise a plain-English reason. */
export function checkProof(body: unknown, want: DomainProofSpec): string | null {
  const entries = (body as { truebill?: unknown } | null)?.truebill;
  const list = Array.isArray(entries) ? entries : entries ? [entries] : [];
  if (!list.length) return 'The file has no "truebill" entry.';
  const mine = list.find((e) => typeof e === "object" && e !== null && String((e as { account?: unknown }).account ?? "").toLowerCase() === want.account.toLowerCase());
  if (!mine) return `The file does not name ${want.account}.`;
  const e = mine as Record<string, unknown>;
  if (e.chainId !== want.chainId) return `The file is for chain ${String(e.chainId)}, not ${want.chainId}.`;
  if (String(e.registry ?? "").toLowerCase() !== want.registry.toLowerCase()) return "The file names a different registry contract.";
  return null;
}

export async function fetchProof(domain: string, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const url = proofUrl(domain);
  let res: Response;
  try {
    // Redirects are refused: a proof must be served by the domain itself, not forwarded from somewhere else.
    res = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(8_000), headers: { accept: "application/json" } });
  } catch (e) {
    throw new Error(`Could not fetch ${url} (${e instanceof Error ? e.message : "network error"}).`);
  }
  if (!res.ok) throw new Error(`${url} answered ${res.status}. Publish the proof file there.`);
  const text = await res.text();
  if (text.length > 8_192) throw new Error("The proof file is too large.");
  try { return JSON.parse(text); } catch { throw new Error(`${url} is not valid JSON.`); }
}

export interface Attestation {
  account: string;
  name: string;
  domain: string;
  level: number;
  txHash: string;
  at: string;
}

const file = (network: string) => path.join(DEPLOYMENTS_DIR, `attestations.${network}.json`);

export function loadAttestations(network: string): Attestation[] {
  try { return JSON.parse(fs.readFileSync(file(network), "utf8")) as Attestation[]; } catch { return []; }
}

function saveAttestation(network: string, a: Attestation) {
  const rest = loadAttestations(network).filter((x) => x.account.toLowerCase() !== a.account.toLowerCase());
  fs.writeFileSync(file(network), JSON.stringify(a.level ? [...rest, a] : rest, null, 2) + "\n");
}

interface Ctx { pub: PublicClient; net: { name: string; hasPrecompile: boolean }; dep: Deployment; attesterMnemonic: string; log?: (s: string) => void }

/** Verifies the domain proof for `account`, then sets the badge. Throws with a plain reason if anything does not check out. */
export async function attest(c: Ctx, account: Address, domainInput: string, fetchImpl: typeof fetch = fetch): Promise<Attestation> {
  const say = c.log ?? (() => {});
  const r = artifact("BusinessRegistry", "BusinessRegistry");
  const domain = parseDomain(domainInput);
  const [biz, registered] = (await c.pub.readContract({ address: c.dep.registry, abi: r.abi, functionName: "getBusiness", args: [account] })) as unknown as readonly [{ name: string }, boolean];
  if (!registered) throw new Error(`${account} is not a registered business.`);
  const wallet = await evmWallet(c.net as never, c.attesterMnemonic);
  const attester = (await c.pub.readContract({ address: c.dep.registry, abi: r.abi, functionName: "attester" })) as Address;
  if (attester.toLowerCase() !== wallet.account!.address.toLowerCase()) throw new Error(`This account (${wallet.account!.address}) is not the registry's attester (${attester}).`);

  say(`Fetching ${proofUrl(domain)}`);
  const problem = checkProof(await fetchProof(domain, fetchImpl), { chainId: c.dep.evmChainId, registry: c.dep.registry, account });
  if (problem) throw new Error(`Domain proof failed: ${problem}`);

  const txHash = await sendTx(c.pub, wallet, { address: c.dep.registry, abi: r.abi, functionName: "setVerified", args: [account, VERIFIED_DOMAIN] });
  const a: Attestation = { account, name: biz.name, domain, level: VERIFIED_DOMAIN, txHash, at: new Date().toISOString() };
  saveAttestation(c.net.name, a);
  say(`Verified "${biz.name}" (${account}) as the controller of ${domain}.`);
  return a;
}

export async function revoke(c: Ctx, account: Address): Promise<Hex> {
  const r = artifact("BusinessRegistry", "BusinessRegistry");
  const wallet = await evmWallet(c.net as never, c.attesterMnemonic);
  const txHash = await sendTx(c.pub, wallet, { address: c.dep.registry, abi: r.abi, functionName: "setVerified", args: [account, 0] });
  saveAttestation(c.net.name, { account, name: "", domain: "", level: 0, txHash, at: new Date().toISOString() });
  return txHash;
}
