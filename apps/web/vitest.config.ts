import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { workspaceSourceAliases } from "../../vitest.config.ts";

export default defineConfig({
  plugins: [react()],
  resolve: { alias: workspaceSourceAliases },
  test: {
    name: "web",
    environment: "jsdom",
    // config/ holds the Node-side Vite helpers. Their tests opt out of jsdom per file.
    include: ["src/**/*.test.{ts,tsx}", "config/**/*.test.ts"],
  },
});
