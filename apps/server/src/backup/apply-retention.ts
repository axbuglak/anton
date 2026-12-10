import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readManifest } from "./read-manifest.js";
import { planRetention } from "./retention.js";
import type { RetentionPolicy } from "./retention.js";

const FOLDER_PATTERN = /^(anton-backup-\d{8}T\d{9}Z)(-\d+)?$/;

const folderBase = (createdAt: Date): string =>
  `anton-backup-${createdAt.toISOString().replace(/[-:.]/g, "")}`;

/**
 * Deletes backup folders the policy no longer keeps. A folder is a candidate only when it is a
 * real directory (never a link) owned by this user, has a valid manifest, its name matches the
 * manifest's createdAt, and that date is not in the future. The date comes from the manifest, not
 * from the name. Anything else is skipped: never deleted, never given a slot, never an error.
 * Returns the removed folder names.
 */
export function applyRetention(
  outputRoot: string,
  policy: RetentionPolicy,
  now: Date = new Date(),
): string[] {
  const entries = readdirSync(outputRoot).flatMap((name) => {
    const createdAt = candidateDate(outputRoot, name, now);
    return createdAt === undefined ? [] : [{ name, createdAt }];
  });
  const { remove } = planRetention(entries, policy);
  for (const entry of remove) {
    rmSync(join(outputRoot, entry.name), { recursive: true, force: true });
  }
  return remove.map((entry) => entry.name);
}

function candidateDate(outputRoot: string, name: string, now: Date): Date | undefined {
  const match = FOLDER_PATTERN.exec(name);
  if (match === null) {
    return undefined;
  }
  try {
    const path = join(outputRoot, name);
    const info = lstatSync(path);
    const ownedByUs = process.getuid === undefined || info.uid === process.getuid();
    if (!info.isDirectory() || !ownedByUs) {
      return undefined;
    }
    const createdAt = new Date(readManifest(path).createdAt);
    const valid = !Number.isNaN(createdAt.getTime()) && createdAt.getTime() <= now.getTime();
    return valid && folderBase(createdAt) === match[1] ? createdAt : undefined;
  } catch {
    return undefined;
  }
}
