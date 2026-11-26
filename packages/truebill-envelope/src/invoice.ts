import { EnvelopeError } from "./errors.js";

export const INVOICE_VERSION = "truebill/1";

export interface InvoiceLine {
  description: string;
  /** Positive integer. */
  qty: number;
  /** Decimal string, e.g. "450.00". */
  unitPrice: string;
}

/**
 * Invoice v1. There is deliberately NO payout field: payment always goes to
 * the payout address in BusinessRegistry. `validateInvoice` rejects any key
 * not listed here, so a payout (or "new bank details") field cannot be smuggled in.
 */
export interface Invoice {
  version: typeof INVOICE_VERSION;
  invoiceId: string;
  issuer: string;
  customer: string;
  issuedAt: string;
  dueAt: string;
  currency: string;
  lines: InvoiceLine[];
  total: string;
  memo?: string;
  /** 16 random bytes, hex (32 chars). */
  nonce: string;
}

const INVOICE_KEYS = new Set([
  "version", "invoiceId", "issuer", "customer", "issuedAt", "dueAt", "currency", "lines", "total", "memo", "nonce",
]);
const LINE_KEYS = new Set(["description", "qty", "unitPrice"]);

const ADDRESS = /^(0x[0-9a-fA-F]{40}|qor1[02-9ac-hj-np-z]{38})$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const DECIMAL = /^(0|[1-9]\d*)(\.\d{1,6})?$/;
const SCALE = 6;

/** Strict calendar check: V8's Date.parse rolls "02-31" over to March instead of rejecting it. */
function isRealUtcTimestamp(s: string): boolean {
  if (!ISO_UTC.test(s)) return false;
  const t = Date.parse(s);
  if (Number.isNaN(t)) return false;
  return new Date(t).toISOString().slice(0, 19) === s.slice(0, 19);
}

export const MAX_LINES = 200;
export const MAX_TEXT = 500;
export const MAX_MEMO = 2000;

function fail(msg: string): never {
  throw new EnvelopeError("INVALID_INVOICE", msg);
}

/** Decimal string -> integer micro-units (6 dp). */
export function parseAmount(s: string, field = "amount"): bigint {
  if (typeof s !== "string" || !DECIMAL.test(s)) fail(`${field} must be a decimal string with at most ${SCALE} places`);
  const [whole, frac = ""] = s.split(".");
  return BigInt(whole!) * 10n ** BigInt(SCALE) + BigInt(frac.padEnd(SCALE, "0"));
}

export function formatAmount(units: bigint): string {
  const whole = units / 10n ** BigInt(SCALE);
  const frac = (units % 10n ** BigInt(SCALE)).toString().padStart(SCALE, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Throws `EnvelopeError("INVALID_INVOICE")` unless `x` is a well-formed, strictly-shaped v1 invoice. */
export function validateInvoice(x: unknown): asserts x is Invoice {
  if (!x || typeof x !== "object" || Array.isArray(x)) fail("invoice must be an object");
  const o = x as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!INVOICE_KEYS.has(k)) fail(`unknown invoice field "${k}" (invoices cannot carry payout details)`);

  if (o.version !== INVOICE_VERSION) fail(`version must be "${INVOICE_VERSION}"`);
  const str = (k: string, max = MAX_TEXT) => {
    const v = o[k];
    if (typeof v !== "string" || v.length === 0 || v.length > max) fail(`${k} must be a non-empty string (max ${max})`);
    return v;
  };
  str("invoiceId", 64);
  if (!ADDRESS.test(str("issuer"))) fail("issuer must be a QoreChain address");
  if (!ADDRESS.test(str("customer"))) fail("customer must be a QoreChain address");
  const issued = str("issuedAt"), due = str("dueAt");
  if (!isRealUtcTimestamp(issued)) fail("issuedAt must be an ISO-8601 UTC timestamp");
  if (!isRealUtcTimestamp(due)) fail("dueAt must be an ISO-8601 UTC timestamp");
  if (Date.parse(due) < Date.parse(issued)) fail("dueAt cannot be before issuedAt");
  if (!/^[A-Za-z0-9]{1,12}$/.test(str("currency", 12))) fail("currency must be 1-12 letters or digits");
  if (!/^[0-9a-f]{32}$/.test(str("nonce", 32))) fail("nonce must be 16 random bytes as 32 lowercase hex characters");
  if (o.memo !== undefined && (typeof o.memo !== "string" || o.memo.length > MAX_MEMO)) fail(`memo must be a string (max ${MAX_MEMO})`);

  if (!Array.isArray(o.lines) || o.lines.length === 0 || o.lines.length > MAX_LINES) fail(`lines must be an array of 1-${MAX_LINES} items`);
  let sum = 0n;
  o.lines.forEach((l: unknown, i: number) => {
    if (!l || typeof l !== "object" || Array.isArray(l)) fail(`lines[${i}] must be an object`);
    const line = l as Record<string, unknown>;
    for (const k of Object.keys(line)) if (!LINE_KEYS.has(k)) fail(`unknown field "${k}" in lines[${i}]`);
    if (typeof line.description !== "string" || !line.description || line.description.length > MAX_TEXT) fail(`lines[${i}].description is required`);
    if (!Number.isSafeInteger(line.qty) || (line.qty as number) < 1) fail(`lines[${i}].qty must be a positive integer`);
    sum += BigInt(line.qty as number) * parseAmount(line.unitPrice as string, `lines[${i}].unitPrice`);
  });
  const total = parseAmount(o.total as string, "total");
  if (total !== sum) fail(`total ${o.total} does not equal the sum of the lines (${formatAmount(sum)})`);
}

/** Fresh random 16-byte nonce as lowercase hex (uses Web Crypto: browser and Node 20+). */
export function newNonce(): string {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
