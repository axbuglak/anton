import { readFileSync } from "node:fs";
import { z } from "zod";

const packageJsonSchema = z.object({ version: z.string().min(1) });

// This file sits one level below the package root in both src/ (tsx) and dist/ (built output).
const PACKAGE_JSON_URL = new URL("../package.json", import.meta.url);

export function readPackageVersion(packageJsonUrl: URL = PACKAGE_JSON_URL): string {
  const parsed: unknown = JSON.parse(readFileSync(packageJsonUrl, "utf8"));
  return packageJsonSchema.parse(parsed).version;
}
