import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The public REST APIs send no CORS headers, so the browser reaches them
// through the dev (and preview) server: /lcd-testnet and /lcd-mainnet are
// forwarded to each network's REST endpoint (see REST_PROXY in src/App.tsx).
// In production, serve the app behind a proxy that does the same.
const rest = (target: string) => ({
  target,
  changeOrigin: true,
  rewrite: (p: string) => p.replace(/^\/lcd-(testnet|mainnet)/, ""),
});
const proxy = {
  "/lcd-testnet": rest("https://api-testnet.qore.host"),
  "/lcd-mainnet": rest("https://api.qore.host"),
};

/** Link previews need an absolute image URL. Set VITE_PUBLIC_URL (e.g. https://truebill.example) when building for a host. */
const publicUrl = (process.env.VITE_PUBLIC_URL ?? "").replace(/\/+$/, "");
const htmlVars = { name: "truebill-html-vars", transformIndexHtml: (html: string) => html.replaceAll("%PUBLIC_URL%", publicUrl) };

export default defineConfig({
  plugins: [react(), htmlVars],
  server: { port: 5173, proxy },
  preview: { proxy },
});
