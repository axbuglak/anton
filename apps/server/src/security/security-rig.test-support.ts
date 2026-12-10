import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Approval } from "@anton/domain";
import { afterEach, expect, vi } from "vitest";
import { createRig } from "../approval/approval-rig.test-support.js";
import type { RigOptions, Session } from "../approval/approval-rig.test-support.js";
import { createVaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import type { VaultFixture } from "../tools/obsidian-fixtures.test-support.js";

// Shared setup of the security suite. It reuses the REAL composition of the approval rig (engine,
// approval service, gate, pipeline, loop, SQLite file) and only scripts the model.

export const WRITABLE_FOLDER = "Anton/Inbox";

/** Opens generated vaults and closes them after each test. Call once per test file. */
export function useVaults(): (
  notes?: Record<string, string>,
  excluded?: string[],
) => Promise<VaultFixture> {
  const open: VaultFixture[] = [];
  afterEach(async () => {
    for (const vault of open.splice(0)) await vault.close();
  });
  return async (notes = { "Garden.md": "# Garden\n" }, excluded = []) => {
    const created = await createVaultFixture(notes, excluded, [WRITABLE_FOLDER]);
    open.push(created);
    return created;
  };
}

export { createRig };
export type { RigOptions, Session };

export async function waitPaused(session: Session, runId: string): Promise<void> {
  await vi.waitFor(() => {
    expect(session.services.repositories.runs.get(runId)?.status).toBe("awaiting_approval");
  });
}

export function latestApproval(session: Session, runId: string): Approval {
  const approval = session.services.repositories.approvals.listByRun(runId).at(-1);
  if (approval === undefined) throw new Error("the run has no approval");
  return approval;
}

export function executionsOf(session: Session, runId: string) {
  return session.services.repositories.toolExecutions.listByRun(runId);
}

/** The text of the last tool message in the model's most recent request. */
export function lastToolMessage(session: Session): string {
  return JSON.stringify(
    session.provider.requests.at(-1)?.messages.findLast((message) => message.role === "tool"),
  );
}

export function notesIn(vault: VaultFixture, folder = WRITABLE_FOLDER): string[] {
  const directory = join(vault.root, folder);
  return existsSync(directory) ? readdirSync(directory).filter((name) => name.endsWith(".md")) : [];
}

export function requireChat(session: Session) {
  if (session.services.chat === undefined) throw new Error("no chat service");
  return session.services.chat;
}

/** Every table of the database as one string, plus the WAL bytes, for planted-secret scans. */
export function wholeDatabaseText(session: Session, path: string): string {
  session.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  return (
    JSON.stringify(
      (
        session.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
          )
          .all() as { name: string }[]
      ).map(({ name }) => session.db.prepare(`SELECT * FROM "${name}"`).all()),
    ) +
    readIfExists(path) +
    readIfExists(`${path}-wal`)
  );
}

function readIfExists(file: string): string {
  return existsSync(file) ? readFileSync(file).toString("latin1") : "";
}
