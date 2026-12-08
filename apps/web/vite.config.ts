import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import { workspaceSourceAliases } from "../../vitest.config.ts";
import { resolveDevProxyTarget } from "./config/dev-proxy-target.ts";
import { devServerFs } from "./config/dev-server-fs.ts";

const DEV_PORT = 5173;
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const pathInRepo = (relative: string): string => resolve(REPO_ROOT, relative);

export default defineConfig(({ mode }) => {
  // The server reads the root .env (tsx --env-file-if-exists), so the proxy must too. A real
  // environment variable wins over the file, as it does for the server.
  const env = { ...loadEnv(mode, REPO_ROOT, "ANTON_"), ...process.env };

  return {
    plugins: [react()],
    resolve: { alias: workspaceSourceAliases },
    server: {
      host: "127.0.0.1",
      port: DEV_PORT,
      strictPort: true,
      fs: devServerFs({
        webRoot: pathInRepo("apps/web"),
        packagesRoot: pathInRepo("packages"),
        nodeModulesRoot: pathInRepo("node_modules"),
      }),
      // Same-origin in development: the backend has no CORS by design (ADR-0016).
      // Anchored with a slash so /apiary or /api-docs are not forwarded.
      proxy: { "^/api/": { target: resolveDevProxyTarget(env), changeOrigin: true } },
    },
  };
});
