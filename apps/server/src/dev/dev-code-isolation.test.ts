import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Guards the production build: nothing outside src/dev and the tests may reach the scripted fake.

const SOURCE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_FILE = /\.test\.ts$|\.test-support\.ts$|-test-harness\.ts$/;
const FORBIDDEN_IMPORTS = [
  /from\s+["'][^"']*\/dev\//,
  // A dynamic `import("./dev/x.js")` and a side-effect `import "./dev/x.js"` skip the `from` form.
  /\bimport\s*\(\s*["'][^"']*\/dev\//,
  /\bimport\s+["'][^"']*\/dev\//,
  /\bFakeProvider\b/,
];

function listSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? listSourceFiles(path) : [path];
  });
}

describe("dev-only code isolation", () => {
  it("is not reachable from production source files", () => {
    const productionFiles = listSourceFiles(SOURCE_ROOT).filter(
      (path) =>
        path.endsWith(".ts") &&
        !TEST_FILE.test(path) &&
        !relative(SOURCE_ROOT, path).startsWith("dev/"),
    );
    expect(productionFiles.length).toBeGreaterThan(0);

    const offenders = productionFiles
      .filter((path) => {
        const content = readFileSync(path, "utf8");
        return FORBIDDEN_IMPORTS.some((pattern) => pattern.test(content));
      })
      .map((path) => relative(SOURCE_ROOT, path));

    expect(offenders).toEqual([]);
  });
});

describe("dev-only tools isolation", () => {
  it("is imported only by native-tools.ts, dev files and tests", () => {
    const importers = listSourceFiles(SOURCE_ROOT)
      .filter((path) => path.endsWith(".ts") && !TEST_FILE.test(path))
      .filter((path) => !relative(SOURCE_ROOT, path).startsWith("dev/"))
      .filter((path) =>
        /\bsystem-echo\b|createSystemEchoTool|SYSTEM_ECHO/.test(readFileSync(path, "utf8")),
      )
      .map((path) => relative(SOURCE_ROOT, path))
      .filter((path) => path !== "tools/system-echo.ts");

    expect(importers).toEqual(["tools/native-tools.ts"]);
  });
});

describe("forbidden import patterns", () => {
  const matchesAny = (text: string): boolean =>
    FORBIDDEN_IMPORTS.some((pattern) => pattern.test(text));

  it.each([
    'import { x } from "./dev/fake-model-server.js";',
    'const mod = await import("./dev/fake-model-server.js");',
    "const mod = import( './dev/fake-model-server.js' );",
    'import "./dev/register-fake.js";',
    "import '../dev/register-fake.js';",
  ])("flags %s", (text) => {
    expect(matchesAny(text)).toBe(true);
  });

  it.each([
    'import { x } from "./device/status.js";',
    'const mod = await import("./config/load-config.js");',
    'import "./logging/setup.js";',
    "// the dev server is started separately",
    'const label = "development";',
  ])("does not flag %s", (text) => {
    expect(matchesAny(text)).toBe(false);
  });
});
