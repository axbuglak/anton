import { createHash } from "node:crypto";
import { migrateDatabase, openDatabase, createSqliteNoteIndexStore } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import type { NoteIndexStore } from "@anton/domain";
import { NoteSourceError } from "../ports.js";
import type { NoteAnalyzer, NoteListResult, NoteSource, NoteText } from "../ports.js";

// Test-only wiring. `memory` may not import the real parser (it lives in an integration), so the
// tests use a small analyzer that splits on blank lines and a source backed by a Map.

const T0 = "2026-03-04T05:06:07.089Z";
const CHUNK_ID_HEX_LENGTH = 32;

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export const paragraphAnalyzer: NoteAnalyzer = {
  analyze(path, text) {
    if (text.includes("POISON")) {
      throw new Error(`cannot analyze ${text}`);
    }
    const chunks = [];
    let offset = 0;
    for (const part of text.split("\n\n")) {
      const start = text.indexOf(part, offset);
      offset = start + part.length;
      if (part.trim() === "") continue;
      chunks.push({
        id: `chk_${sha256(`${path}:${String(start)}:${String(offset)}`).slice(0, CHUNK_ID_HEX_LENGTH)}`,
        headingPath: "",
        startOffset: start,
        endOffset: offset,
        contentHash: sha256(part),
        text: part,
      });
    }
    const firstLine = text.split("\n", 1)[0] ?? "";
    return {
      contentHash: sha256(text),
      title: firstLine.startsWith("# ") ? firstLine.slice(2) : null,
      chunks,
    };
  },
};

export interface FakeVault extends NoteSource {
  set(path: string, content: string, modifiedAt?: string): void;
  delete(path: string): void;
  /** Makes `read` of this path fail with a source error. */
  failRead(path: string, code: "too_large" | "read_failed"): void;
  /** Lists a directory as skipped, like an unreadable subfolder. */
  setIncomplete(value: boolean): void;
  failList(code: "too_many_notes" | "too_deep" | "unavailable"): void;
  readonly reads: string[];
}

export function createFakeVault(): FakeVault {
  const notes = new Map<string, { content: string; modifiedAt: string }>();
  const readFailures = new Map<string, "too_large" | "read_failed">();
  let incomplete = false;
  let listFailure: "too_many_notes" | "too_deep" | "unavailable" | undefined;
  const reads: string[] = [];
  return {
    reads,
    set(path, content, modifiedAt = T0) {
      notes.set(path, { content, modifiedAt });
    },
    delete(path) {
      notes.delete(path);
    },
    failRead(path, code) {
      readFailures.set(path, code);
    },
    setIncomplete(value) {
      incomplete = value;
    },
    failList(code) {
      listFailure = code;
    },
    list(): Promise<NoteListResult> {
      if (listFailure !== undefined) {
        return Promise.reject(new NoteSourceError(listFailure));
      }
      return Promise.resolve({
        notes: [...notes.entries()]
          .map(([path, note]) => ({ path, modifiedAt: note.modifiedAt }))
          .sort((a, b) => (a.path < b.path ? -1 : 1)),
        incomplete,
      });
    },
    read(path): Promise<NoteText> {
      reads.push(path);
      const failure = readFailures.get(path);
      if (failure !== undefined) {
        return Promise.reject(new NoteSourceError(failure));
      }
      const note = notes.get(path);
      if (note === undefined) {
        return Promise.reject(new NoteSourceError("not_found"));
      }
      return Promise.resolve({ path, modifiedAt: note.modifiedAt, content: note.content });
    },
  };
}

/** The check that detects a desync of an external-content table (needs rank = 1). */
export function ftsIntegrityCheck(db: SqliteDatabase): void {
  db.exec("INSERT INTO note_chunks_fts (note_chunks_fts, rank) VALUES ('integrity-check', 1)");
}

export interface IndexFixture {
  readonly db: SqliteDatabase;
  readonly store: NoteIndexStore;
}

export function createIndexFixture(): IndexFixture {
  const db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
  return { db, store: createSqliteNoteIndexStore(db, { clock: { now: () => new Date(T0) } }) };
}
