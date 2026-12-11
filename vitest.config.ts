import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

// Tests import workspace packages from source, so they run without a prior build.
// Exported so vitest.live.config.ts resolves packages the same way.
// An integration is imported as @anton/integration-<name> and lives in integrations/<name>, so its
// alias comes first: the packages pattern below would also match it.
export const workspaceSourceAliases = [
  // `@anton/integration-<name>/testing`: test doubles that the production entry does not export.
  {
    find: /^@anton\/integration-([^/]+)\/testing$/,
    replacement: fileURLToPath(new URL("./integrations/$1/src/testing/index.ts", import.meta.url)),
  },
  {
    find: /^@anton\/integration-([^/]+)$/,
    replacement: fileURLToPath(new URL("./integrations/$1/src/index.ts", import.meta.url)),
  },
  {
    find: /^@anton\/([^/]+)$/,
    replacement: fileURLToPath(new URL("./packages/$1/src/index.ts", import.meta.url)),
  },
];

export default defineConfig({
  test: {
    passWithNoTests: false,
    projects: [
      {
        resolve: { alias: workspaceSourceAliases },
        test: {
          name: "node",
          include: [
            "{apps,packages,integrations}/*/src/**/*.test.ts",
            "infrastructure/scripts/**/*.test.mjs",
          ],
          // Live tests call the real gateway: they run only through vitest.live.config.ts.
          // The web app has its own jsdom project.
          exclude: [...configDefaults.exclude, "**/*.live.test.ts", "apps/web/**"],
        },
      },
      "apps/web",
    ],
  },
});
