import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { safeCause } from "@anton/database";
import { BackupError } from "./backup-error.js";
import { MANIFEST_FILE_NAME, manifestSchema } from "./manifest.js";
import type { BackupManifest } from "./manifest.js";

/** Reads and validates `manifest.json`. Closed errors only; the file content is never echoed. */
export function readManifest(backupDir: string): BackupManifest {
  const path = join(backupDir, MANIFEST_FILE_NAME);
  if (!existsSync(path)) {
    throw new BackupError("manifest_missing");
  }
  try {
    return manifestSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    throw new BackupError("manifest_invalid", { cause: safeCause(error) });
  }
}
