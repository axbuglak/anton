import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Guards the production build: nothing outside src/dev and the tests may reach the scripted fake.

const SOURCE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_FILE = /\.test\.ts$|\.test-support\.ts$|-test-harness\.ts$/;
const FORBIDDEN_IMPORTS = [/from\s+["'][^"']*\/dev\//, /\bFakeProvider\b/];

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
