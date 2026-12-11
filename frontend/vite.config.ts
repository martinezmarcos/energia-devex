import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin, type ProxyOptions } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

import { KOIOS_PROXY_PATH, readConfig } from "./src/config.ts";

const here = fileURLToPath(new URL(".", import.meta.url));

/**
 * A JSON file outside the app, imported as a virtual module: the parsed JSON
 * (default export), or null while the file is missing. `path` is relative to
 * this folder. The dev server reloads the page when the file appears, changes
 * or goes.
 */
function jsonModule(id: string, path: string): Plugin {
  const resolvedId = `\0${id}`;
  const file = resolve(here, path);
  return {
    name: id.replace("virtual:", ""),
    resolveId: (source) => (source === id ? resolvedId : null),
    configureServer(server) {
      server.watcher.add(file);
      const reload = (changed: string) => {
        if (resolve(changed) !== file) return;
        const module = server.moduleGraph.getModuleById(resolvedId);
        if (module) server.moduleGraph.invalidateModule(module);
        server.ws.send({ type: "full-reload" });
      };
      for (const event of ["add", "change", "unlink"] as const) server.watcher.on(event, reload);
    },
    load(source) {
      if (source !== resolvedId) return null;
      const value = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
      return [
        `export const path = ${JSON.stringify(path)};`,
        `export default ${JSON.stringify(value)};`,
      ].join("\n");
    },
  };
}

/**
 * Koios sends no CORS headers, so the browser cannot call it: the dev and
 * preview servers forward KOIOS_PROXY_PATH to it. Without a token Mesh still
 * sends `Authorization: Bearer `, which Koios refuses (403): drop it.
 */
function koiosProxy(upstream: string): Record<string, ProxyOptions> {
  return {
    [KOIOS_PROXY_PATH]: {
      target: upstream,
      changeOrigin: true,
      rewrite: (path) => path.slice(KOIOS_PROXY_PATH.length),
      configure: (proxy) => {
        proxy.on("proxyReq", (request) => {
          const auth = request.getHeader("authorization");
          if (typeof auth === "string" && /^Bearer\s*(undefined)?$/i.test(auth.trim())) {
            request.removeHeader("authorization");
          }
        });
      },
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, here);
  const app = readConfig(env);
  const proxy =
    app.ok && app.config.provider.kind === "koios" ? koiosProxy(app.config.provider.upstream) : undefined;
  return {
    plugins: [
      react(),
      // Mesh's Cardano libraries expect Node's Buffer, process and crypto
      // modules in the browser. Not vm: its only user (asn1.js, under the
      // crypto polyfill) falls back without it, and its polyfill uses eval.
      nodePolyfills({ exclude: ["vm"], globals: { Buffer: true, global: true, process: true } }),
      // The cofi deployment on the network (contract addresses, Settings, demo
      // wallets), written by the preprod deploy; its path is VITE_COFI_DEPLOYMENT.
      jsonModule("virtual:cofi-deployment", env.VITE_COFI_DEPLOYMENT || "../deployments/preprod.json"),
      // The on-chain blueprint (AGENTS.md, golden rule 1): cofi's script.
      jsonModule("virtual:cofi-blueprint", "../blueprint/plutus.json"),
    ],
    // Mesh's Cardano libraries alone weigh about 3 MB (750 kB gzipped).
    build: { target: "es2022", chunkSizeWarningLimit: 4_000 },
    server: { proxy },
    preview: { proxy },
  };
});
