import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { DecisionEntry } from "./log.js";
import { validatePolicy, type PolicyStore } from "./policy.js";

export interface ApiOptions {
  /** Shared secret the dashboard must send as `Authorization: Bearer <token>`. Required: the API can change what the agent may pay. */
  token: string;
  logFile: string;
  policy: PolicyStore;
  status: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Browser origin(s) allowed to call the API (the dashboard), comma separated. Default http://localhost:5173. */
  allowOrigin?: string;
}

const MAX_BODY = 64 * 1024;

/** Reads the newest `limit` decisions from the JSONL log, newest first. Malformed lines are skipped. */
export function readDecisions(file: string, limit: number): DecisionEntry[] {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: DecisionEntry[] = [];
  for (const line of text.split("\n").reverse()) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as DecisionEntry);
    } catch {
      /* skip a torn line */
    }
    if (out.length >= limit) break;
  }
  return out;
}

/** Wrong-token attempts allowed per client address per window before it is shut out. The token is the only gate to the payment limits. */
const MAX_BAD_TOKENS = 10;
const BAD_TOKEN_WINDOW_MS = 10 * 60 * 1000;

const safeEqual = (a: string, b: string) => {
  const A = Buffer.from(a), B = Buffer.from(b);
  return A.length === B.length && timingSafeEqual(A, B);
};

/** Tiny local control API for the dashboard (Screen 6). Bind it to 127.0.0.1. */
export function createAgentApi(o: ApiOptions): http.Server {
  if (!o.token || o.token.length < 16) throw new Error("AGENT_API_TOKEN must be at least 16 characters.");
  const allowed = (o.allowOrigin ?? "http://localhost:5173").split(",").map((x) => x.trim().replace(/\/+$/, "")).filter(Boolean);
  /** Echo the caller's origin only if it is on the list; otherwise name the first one (the browser then refuses the response). */
  const originFor = (req: http.IncomingMessage) => { const got = String(req.headers.origin ?? ""); return allowed.includes(got) ? got : allowed[0]!; };
  const failures = new Map<string, number[]>();
  const clientOf = (req: http.IncomingMessage) => String(req.headers["fly-client-ip"] ?? req.socket.remoteAddress ?? "?");
  return http.createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, {
        "content-type": "application/json",
        "access-control-allow-origin": originFor(req),
        vary: "origin",
        "access-control-allow-methods": "GET, PUT, OPTIONS",
        "access-control-allow-headers": "authorization, content-type",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(body));
    };
    if (req.method === "OPTIONS") return send(204, {});
    if (req.method === "GET" && (req.url ?? "").split("?")[0] === "/health") return send(200, { ok: true }); // for the host's health check; reveals nothing
    const now = Date.now();
    const client = clientOf(req);
    const recent = (failures.get(client) ?? []).filter((t) => now - t < BAD_TOKEN_WINDOW_MS);
    if (recent.length >= MAX_BAD_TOKENS) return send(429, { error: "Too many wrong tokens. Try again later." });
    const auth = req.headers.authorization ?? "";
    if (!auth.startsWith("Bearer ") || !safeEqual(auth.slice(7), o.token)) {
      recent.push(now);
      failures.set(client, recent);
      if (failures.size > 5_000) for (const [k, v] of failures) if (!v.some((t) => now - t < BAD_TOKEN_WINDOW_MS)) failures.delete(k);
      return send(401, { error: "Wrong or missing access token." });
    }

    const url = new URL(req.url ?? "/", "http://x");
    try {
      if (req.method === "GET" && url.pathname === "/status") return send(200, await o.status());
      if (req.method === "GET" && url.pathname === "/decisions") {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 100) || 100, 1), 500);
        return send(200, { decisions: readDecisions(o.logFile, limit) });
      }
      if (req.method === "GET" && url.pathname === "/policy") return send(200, o.policy.get());
      if (req.method === "PUT" && url.pathname === "/policy") {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const c of req) {
          size += (c as Buffer).length;
          if (size > MAX_BODY) return send(413, { error: "Request too large." });
          chunks.push(c as Buffer);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return send(400, { error: "Body is not valid JSON." });
        }
        let next;
        try {
          next = validatePolicy(parsed);
        } catch (e) {
          return send(400, { error: e instanceof Error ? e.message : "Invalid policy." });
        }
        o.policy.set(next);
        return send(200, next);
      }
      return send(404, { error: "Not found." });
    } catch (e) {
      return send(500, { error: e instanceof Error ? e.message : "Server error." });
    }
  });
}
