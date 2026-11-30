import fs from "node:fs";
import { parseAmount, formatAmount } from "truebill-envelope";

/**
 * What the human lets the agent do on its own. Amounts are decimal strings in the invoice currency (6 dp).
 * Reloaded every poll, so changes (e.g. approving a sender from the dashboard) apply without a restart.
 */
export interface Policy {
  /** When true, only senders in `allowlist` are paid automatically; any other verified sender is HELD for approval. */
  requireAllowlist: boolean;
  /** Lowercase 0x issuer addresses the human has approved. */
  allowlist: string[];
  /** Per-invoice cap; larger invoices are held for a human. */
  maxPerInvoice?: string;
  /** Total the agent may pay out per rolling 24 hours; beyond that, invoices are held. */
  dailyCap?: string;
}

export const DEFAULT_POLICY: Policy = { requireAllowlist: false, allowlist: [] };

const ADDR = /^0x[0-9a-fA-F]{40}$/;

/** Throws a plain-English Error on anything malformed; returns a normalised copy. */
export function validatePolicy(x: unknown): Policy {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error("Policy must be an object.");
  const o = x as Record<string, unknown>;
  const allowed = new Set(["requireAllowlist", "allowlist", "maxPerInvoice", "dailyCap"]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) throw new Error(`Unknown policy field "${k}".`);
  if (typeof o.requireAllowlist !== "boolean") throw new Error("requireAllowlist must be true or false.");
  if (!Array.isArray(o.allowlist) || o.allowlist.length > 500) throw new Error("allowlist must be a list of up to 500 addresses.");
  const list = o.allowlist.map((a) => {
    if (typeof a !== "string" || !ADDR.test(a)) throw new Error(`"${String(a)}" is not a full 0x address.`);
    return a.toLowerCase();
  });
  const amount = (v: unknown, name: string): string | undefined => {
    if (v === undefined || v === null || v === "") return undefined;
    if (typeof v !== "string") throw new Error(`${name} must be a decimal amount like "1000.00".`);
    const units = parseAmount(v, name); // throws for bad formats
    if (units <= 0n) throw new Error(`${name} must be more than zero (or left empty for no limit).`);
    return formatAmount(units);
  };
  const p: Policy = { requireAllowlist: o.requireAllowlist, allowlist: [...new Set(list)] };
  const per = amount(o.maxPerInvoice, "maxPerInvoice");
  const day = amount(o.dailyCap, "dailyCap");
  if (per) p.maxPerInvoice = per;
  if (day) p.dailyCap = day;
  return p;
}

export const unitsOf = (v: string | undefined): bigint | undefined => (v ? parseAmount(v) : undefined);

export interface PolicyStore {
  get(): Policy;
  set(p: Policy): void;
}

export class MemoryPolicy implements PolicyStore {
  constructor(private p: Policy = DEFAULT_POLICY) {}
  get() { return this.p; }
  set(p: Policy) { this.p = validatePolicy(p); }
}

export class FilePolicy implements PolicyStore {
  constructor(private file: string) {}
  get(): Policy {
    try {
      return validatePolicy(JSON.parse(fs.readFileSync(this.file, "utf8")));
    } catch {
      return DEFAULT_POLICY; // missing or unreadable file: the permissive default is "no extra limits", never an invented allowance
    }
  }
  set(p: Policy): void {
    const v = validatePolicy(p);
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(v, null, 2));
    fs.renameSync(tmp, this.file);
  }
}
