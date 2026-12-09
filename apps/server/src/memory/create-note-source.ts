import { stat } from "node:fs/promises";
import { VaultError } from "@anton/integration-obsidian";
import type { VaultErrorCode, VaultFs } from "@anton/integration-obsidian";
import { NoteSourceError } from "@anton/memory";
import type { NoteSource, NoteSourceErrorCode } from "@anton/memory";

// Every vault code maps to one fixed memory code, so a path or OS message can never cross over.
const CODE_MAP: Record<VaultErrorCode, NoteSourceErrorCode> = {
  invalid_path: "not_readable",
  path_escapes_vault: "not_readable",
  not_readable: "not_readable",
  not_writable: "not_readable",
  not_a_note: "not_readable",
  not_found: "not_found",
  too_large: "too_large",
  too_many_notes: "too_many_notes",
  too_deep: "too_deep",
  name_unavailable: "read_failed",
  invalid_content: "read_failed",
  vault_unavailable: "unavailable",
  io_error: "read_failed",
};

async function translate<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    throw new NoteSourceError(error instanceof VaultError ? CODE_MAP[error.code] : "read_failed");
  }
}

/** Adapts the read-only vault to the port `memory` defines. The vault policy still decides what is readable. */
export function createNoteSource(vault: VaultFs, rootPath: string): NoteSource {
  return {
    list: () =>
      translate(async () => {
        // The vault walk skips a directory it cannot read, so a vault that vanished (unmounted,
        // not synced yet) lists as empty and a rebuild would wipe the index. Check the root first.
        if (!(await isDirectory(rootPath))) {
          throw new VaultError("vault_unavailable");
        }
        const report = await vault.listNotesReport();
        return {
          notes: report.notes.map((note) => ({ path: note.path, modifiedAt: note.modifiedAt })),
          incomplete: report.skippedDirectories > 0,
        };
      }),
    read: (path) =>
      translate(async () => {
        const note = await vault.readNote(path);
        return { path: note.path, modifiedAt: note.modifiedAt, content: note.content };
      }),
  };
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
