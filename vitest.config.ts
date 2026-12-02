import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

// Tests import workspace packages from source, so they run without a prior build.
// Exported so vitest.live.config.ts resolves packages the same way.
export const workspaceSourceAlias = {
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
    // Live tests call the real gateway: they run only through vitest.live.config.ts.
    exclude: [...configDefaults.exclude, "**/*.live.test.ts"],
    passWithNoTests: false,
  },
});
