import { shake256 } from "@qorechain/pqc";
import { EnvelopeError } from "./errors.js";

const enc = new TextEncoder();

function sortValue(v: unknown, path: string): unknown {
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new EnvelopeError("INVALID_INVOICE", `non-integer number at ${path}; use decimal strings`);
    return v;
  }
  if (Array.isArray(v)) return v.map((x, i) => sortValue(x, `${path}[${i}]`));
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o).sort()) {
      if (o[k] === undefined) continue; // absent optional field, same as missing
      out[k] = sortValue(o[k], `${path}.${k}`);
    }
    return out;
  }
  throw new EnvelopeError("INVALID_INVOICE", `unsupported value at ${path}`);
}

/** Canonical JSON: keys sorted recursively, no whitespace, UTF-8. */
export function canonicalize(value: unknown): Uint8Array {
  return enc.encode(JSON.stringify(sortValue(value, "$")));
}

/** `invoiceHash = SHAKE-256(canonical JSON)`, 32 bytes. This is what is signed and anchored. */
export function invoiceHash(invoice: unknown): Uint8Array {
  return shake256(canonicalize(invoice), 32);
}
