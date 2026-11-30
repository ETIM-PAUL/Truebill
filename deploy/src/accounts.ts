import fs from "node:fs";
import path from "node:path";
import { deriveUnifiedAccount, generateMnemonic } from "@qorechain/sdk";
import { fileURLToPath } from "node:url";

/** Demo cast. The agent pays from the `customer` account (one phrase = EVM key, native key, ML-DSA key and ML-KEM key). */
export const ROLES = ["deployer", "acme", "customer", "scammer"] as const;
export type Role = (typeof ROLES)[number];

export interface SeedAccount {
  role: Role;
  /** 24-word phrase. SECRET. */
  mnemonic: string;
  evm: string;
  cosmos: string;
  /** Acme only: a separate, never-funded address invoices are paid to (the registry payout). */
  payoutEvm?: string;
}

export type SeedAccounts = Record<Role, SeedAccount>;

const here = path.dirname(fileURLToPath(import.meta.url));
export const SEED_DIR = path.resolve(here, "../.seed");
export const accountsFile = (network: string) => path.join(SEED_DIR, `accounts.${network}.json`);

export async function accountFrom(role: Role, mnemonic: string): Promise<SeedAccount> {
  const a = await deriveUnifiedAccount(mnemonic, 0);
  const acct: SeedAccount = { role, mnemonic, evm: a.evm, cosmos: a.cosmos };
  if (role === "acme") acct.payoutEvm = (await deriveUnifiedAccount(mnemonic, 1)).evm;
  return acct;
}

export async function generateAccounts(): Promise<SeedAccounts> {
  const out = {} as SeedAccounts;
  for (const r of ROLES) out[r] = await accountFrom(r, generateMnemonic(256));
  return out;
}

/** Writes the secrets file with owner-only permissions. Refuses to overwrite unless `force`. */
export function saveAccounts(network: string, accounts: SeedAccounts, force = false): string {
  fs.mkdirSync(SEED_DIR, { recursive: true, mode: 0o700 });
  const f = accountsFile(network);
  if (fs.existsSync(f) && !force) throw new Error(`${f} already exists. Refusing to overwrite keys that may hold funds (use --force only if they are empty).`);
  fs.writeFileSync(f, JSON.stringify(accounts, null, 2), { mode: 0o600 });
  return f;
}

export async function loadAccounts(network: string): Promise<SeedAccounts> {
  const f = accountsFile(network);
  if (!fs.existsSync(f)) throw new Error(`No accounts yet. Run: pnpm --filter truebill-deploy seed keys --network ${network}`);
  const raw = JSON.parse(fs.readFileSync(f, "utf8")) as SeedAccounts;
  const out = {} as SeedAccounts;
  for (const r of ROLES) {
    if (!raw[r]?.mnemonic) throw new Error(`${f} is missing the ${r} account.`);
    out[r] = await accountFrom(r, raw[r].mnemonic); // re-derive: never trust stored addresses
  }
  return out;
}

export const publicSummary = (a: SeedAccounts) => ROLES.map((r) => ({ role: r, evm: a[r].evm, cosmos: a[r].cosmos, ...(a[r].payoutEvm ? { payout: a[r].payoutEvm } : {}) }));
