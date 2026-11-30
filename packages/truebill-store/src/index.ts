import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

/**
 * Content-addressed blob store for sealed invoice envelopes.
 *
 *   PUT /e/<sha256-hex>   body must hash to <sha256-hex>; idempotent
 *   GET /e/<sha256-hex>   returns the bytes
 *   GET /health
 *
 * The address IS the SHA-256 of the bytes, so a client verifies what it fetched
 * without trusting the server, and the server cannot alter an envelope undetected.
 * It only ever sees ciphertext (envelopes are ML-KEM sealed in the browser).
 */
export interface StoreOptions {
  dir: string;
  /** Reject bodies larger than this many bytes. Default 256 KiB. */
  maxBytes?: number;
  /** Refuse new envelopes once the store holds this many bytes in total. Default 1 GiB (anyone can upload, so disk must be bounded). */
  maxTotalBytes?: number;
  /** Value for Access-Control-Allow-Origin. Default "*" (blobs are public ciphertext). */
  allowOrigin?: string;
}

const HASH = /^[0-9a-f]{64}$/;
const ROUTE = /^\/e\/([0-9a-f]{64})$/;

export function createStore(opts: StoreOptions): http.Server {
  const max = opts.maxBytes ?? 256 * 1024;
  const origin = opts.allowOrigin ?? "*";
  const maxTotal = opts.maxTotalBytes ?? 1024 * 1024 * 1024;
  fs.mkdirSync(opts.dir, { recursive: true });
  let total = 0;
  for (const f of fs.readdirSync(opts.dir)) {
    if (HASH.test(f)) total += fs.statSync(path.join(opts.dir, f)).size;
  }

  const file = (h: string) => {
    if (!HASH.test(h)) throw new Error("bad hash"); // never build a path from unchecked input
    return path.join(opts.dir, h);
  };

  return http.createServer((req, res) => {
    const send = (status: number, body = "", type = "text/plain") => {
      if (res.headersSent) return;
      res.writeHead(status, {
        "content-type": type,
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "GET, PUT, OPTIONS",
        "access-control-allow-headers": "content-type",
        "x-content-type-options": "nosniff",
      });
      res.end(body);
    };

    const url = (req.url ?? "").split("?")[0]!;
    if (req.method === "OPTIONS") return send(204);
    if (url === "/health") return send(200, "ok");
    const m = ROUTE.exec(url);
    if (!m) return send(404, "not found");
    const hash = m[1]!;

    if (req.method === "GET") {
      try {
        const bytes = fs.readFileSync(file(hash));
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "access-control-allow-origin": origin,
          "cache-control": "public, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
        });
        return res.end(bytes);
      } catch {
        return send(404, "not found");
      }
    }

    if (req.method === "PUT") {
      const declared = Number(req.headers["content-length"] ?? NaN);
      if (Number.isFinite(declared) && declared > max) {
        req.resume();
        return send(413, "too large");
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let aborted = false;
      req.on("data", (c: Buffer) => {
        if (aborted) return;
        size += c.length;
        if (size > max) {
          aborted = true;
          chunks.length = 0;
          send(413, "too large");
          return; // keep draining so the client sees the response
        }
        chunks.push(c);
      });
      req.on("end", () => {
        if (aborted) return;
        const body = Buffer.concat(chunks);
        if (body.length === 0) return send(400, "empty body");
        const actual = createHash("sha256").update(body).digest("hex");
        if (actual !== hash) return send(400, "body does not match the sha256 in the URL");
        const target = file(hash);
        if (!fs.existsSync(target)) {
          if (total + body.length > maxTotal) return send(507, "store is full");
          total += body.length;
          const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
          fs.writeFileSync(tmp, body);
          fs.renameSync(tmp, target);
        }
        send(201, "stored");
      });
      req.on("error", () => {});
      return;
    }

    return send(405, "method not allowed");
  });
}
