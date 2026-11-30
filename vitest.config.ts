import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Tests import workspace packages from source, so they run without a prior build.
const workspaceSourceAlias = {
  find: /^@anton\/([^/]+)$/,
  replacement: fileURLToPath(new URL("./packages/$1/src/index.ts", import.meta.url)),
};

export default defineConfig({
  resolve: { alias: [workspaceSourceAlias] },
  test: {
    include: [
      "{apps,packages,integrations}/*/src/**/*.test.ts",
      "infrastructure/scripts/**/*.test.mjs",
    ],
    passWithNoTests: false,
  },
});
