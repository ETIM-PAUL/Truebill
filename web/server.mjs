// TrueBill web server for Fly.io: static app + envelope store + REST proxy, one process, no dependencies.
//   /            the built app (SPA fallback to index.html)
//   /e/<sha256>  envelope store (PUT/GET), data on a volume
//   /lcd-testnet, /lcd-mainnet   proxy to QoreChain REST: GET, plus POST of an already-signed transaction to /cosmos/tx/v1beta1/txs or .../simulate only (the public REST nodes send no CORS headers)
//   /health
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createStore } from "./store/index.js";

const PORT = Number(process.env.PORT ?? 8080);
const DIST = path.resolve(process.env.WEB_DIR ?? "/srv/dist");
const DATA = process.env.STORE_DIR ?? "/data/envelopes";
const MAX_TOTAL = Number(process.env.STORE_MAX_BYTES ?? 800 * 1024 * 1024);
const PUT_LIMIT = Number(process.env.PUT_LIMIT ?? 60); // uploads per IP per window
const PUT_WINDOW_MS = Number(process.env.PUT_WINDOW_MS ?? 10 * 60 * 1000);
const REST = { "/lcd-testnet": "https://api-testnet.qore.host", "/lcd-mainnet": "https://api.qore.host" };

const storeHandler = createStore({ dir: DATA, maxTotalBytes: MAX_TOTAL }).listeners("request")[0];

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".woff": "font/woff", ".map": "application/json", ".txt": "text/plain; charset=utf-8",
};
const SECURITY = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

// Anyone can upload ciphertext, so uploads are rate limited per client IP (Fly sets fly-client-ip).
function rateLimiter(limit) {
  const hits = new Map();
  return (req) => {
    const ip = String(req.headers["fly-client-ip"] ?? req.socket.remoteAddress ?? "?");
    const now = Date.now();
    const recent = (hits.get(ip) ?? []).filter((t) => now - t < PUT_WINDOW_MS);
    recent.push(now);
    hits.set(ip, recent);
    if (hits.size > 10_000) for (const [k, v] of hits) if (!v.some((t) => now - t < PUT_WINDOW_MS)) hits.delete(k);
    return recent.length > limit;
  };
}
const limited = rateLimiter(PUT_LIMIT);
// Broadcasting a signed transaction is the one write the REST proxy forwards. The transaction is already signed, so this
// adds no power; the limit just keeps the proxy from being used as a free relay.
const broadcastLimited = rateLimiter(Number(process.env.BROADCAST_LIMIT ?? 60));
// Broadcast and simulate: both take an already-signed transaction and neither can do anything its signer could not.
const BROADCAST_PATHS = new Set(["/cosmos/tx/v1beta1/txs", "/cosmos/tx/v1beta1/simulate"]);
const MAX_TX_BYTES = 64 * 1024;

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY, ...headers });
  res.end(body);
}

async function readBody(req, max) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > max) throw new Error("too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function proxyRest(req, res, prefix, rest) {
  const rel = req.url.slice(prefix.length);
  if (!rel.startsWith("/")) return send(res, 404, "not found", { "content-type": "text/plain" });
  const isBroadcast = req.method === "POST" && BROADCAST_PATHS.has(rel.split("?")[0]);
  if (req.method !== "GET" && req.method !== "HEAD" && !isBroadcast) return send(res, 405, "method not allowed", { "content-type": "text/plain" });
  let reqBody;
  if (isBroadcast) {
    if (broadcastLimited(req)) { req.resume(); return send(res, 429, "too many transactions, try again later", { "content-type": "text/plain" }); }
    try { reqBody = await readBody(req, MAX_TX_BYTES); } catch { return send(res, 413, "transaction too large", { "content-type": "text/plain" }); }
  }
  try {
    const r = await fetch(rest + rel, { method: req.method, body: reqBody, signal: AbortSignal.timeout(isBroadcast ? 30_000 : 10_000), headers: isBroadcast ? { accept: "application/json", "content-type": "application/json" } : { accept: "application/json" } });
    const body = Buffer.from(await r.arrayBuffer());
    send(res, r.status, req.method === "HEAD" ? undefined : body, { "content-type": r.headers.get("content-type") ?? "application/json", "cache-control": "no-store" });
  } catch {
    send(res, 502, "upstream unavailable", { "content-type": "text/plain" });
  }
}

function serveStatic(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "method not allowed", { "content-type": "text/plain" });
  let pathname = "/";
  try { pathname = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch { return send(res, 400, "bad request", { "content-type": "text/plain" }); }
  let file = path.resolve(path.join(DIST, pathname));
  if (file !== DIST && !file.startsWith(DIST + path.sep)) return send(res, 403, "forbidden", { "content-type": "text/plain" });
  let stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat || stat.isDirectory()) {
    if (path.extname(pathname)) return send(res, 404, "not found", { "content-type": "text/plain" }); // a missing asset is a 404, not the app
    file = path.join(DIST, "index.html");
    stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) return send(res, 500, "app not built", { "content-type": "text/plain" });
  }
  const ext = path.extname(file);
  const immutable = file.startsWith(path.join(DIST, "assets") + path.sep);
  res.writeHead(200, {
    ...SECURITY,
    "content-type": TYPES[ext] ?? "application/octet-stream",
    "content-length": stat.size,
    "cache-control": immutable ? "public, max-age=31536000, immutable" : ext === ".html" ? "no-cache" : "public, max-age=3600",
  });
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer((req, res) => {
  const url = req.url ?? "/";
  const pathname = url.split("?")[0];
  if (pathname === "/health") return send(res, 200, "ok", { "content-type": "text/plain" });
  if (pathname.startsWith("/e/")) {
    if (req.method === "PUT" && limited(req)) { req.resume(); return send(res, 429, "too many uploads, try again later", { "content-type": "text/plain" }); }
    return storeHandler(req, res);
  }
  for (const [prefix, rest] of Object.entries(REST)) {
    if (pathname === prefix || pathname.startsWith(prefix + "/")) return void proxyRest(req, res, prefix, rest);
  }
  return serveStatic(req, res);
});

server.listen(PORT, "0.0.0.0", () => console.log(`truebill web on :${PORT}; app ${DIST}; store ${DATA}`));
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(() => process.exit(0)));
