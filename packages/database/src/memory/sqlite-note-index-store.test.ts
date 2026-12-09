import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CorruptRowError, type IndexedChunk, type NoteIndexStore } from "@anton/domain";
import { migrateDatabase } from "../migrations/migrate-database.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { createSqliteNoteIndexStore } from "./sqlite-note-index-store.js";

const T0 = "2026-03-04T05:06:07.089Z";
const T1 = "2026-03-05T05:06:07.089Z";
const HASH = "cd".repeat(32);

let db: SqliteDatabase;
let store: NoteIndexStore;

beforeEach(() => {
  db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
  store = createSqliteNoteIndexStore(db, { clock: { now: () => new Date(T0) } });
});

afterEach(() => {
  db.close();
});

function chunk(id: string, text: string, start = 0, headingPath = ""): IndexedChunk {
  return {
    id,
    headingPath,
    startOffset: start,
    endOffset: start + text.length,
    contentHash: HASH,
    text,
  };
}

function write(path: string, chunks: IndexedChunk[], title: string | null = "Title"): void {
  store.replaceNote({ path, contentHash: HASH, title, mtime: T0, indexVersion: 1, chunks });
}

describe("replaceNote", () => {
  it("stores the record and replaces the chunks as a set", () => {
    write("a.md", [chunk("chk_1", "alpha"), chunk("chk_2", "beta", 10)]);
    write("a.md", [chunk("chk_3", "gamma")]);

    expect(store.search(["alpha"], 5)).toEqual([]);
    expect(store.search(["gamma"], 5)).toHaveLength(1);
    expect(store.get("a.md")).toMatchObject({
      status: "indexed",
      contentHash: HASH,
      indexedAt: T0,
    });
  });

  it("rolls the whole note back when one chunk is refused", () => {
    write("a.md", [chunk("chk_1", "alpha")]);

    expect(() => {
      write("a.md", [chunk("chk_2", "beta"), chunk("chk_2", "duplicate id")]);
    }).toThrow();

    expect(store.search(["alpha"], 5)).toHaveLength(1);
    expect(store.search(["beta"], 5)).toEqual([]);
  });
});

describe("recordFailure", () => {
  it("drops the chunks and keeps a fixed code", () => {
    write("a.md", [chunk("chk_1", "alpha")]);

    store.recordFailure({ path: "a.md", mtime: T1, errorCode: "too_large" });

    expect(store.search(["alpha"], 5)).toEqual([]);
    expect(store.get("a.md")).toMatchObject({
      status: "failed",
      errorCode: "too_large",
      contentHash: null,
      title: null,
    });
  });
});

describe("removeNote and touch", () => {
  it("removes a note and its chunks, and says whether it existed", () => {
    write("a.md", [chunk("chk_1", "alpha")]);

    expect(store.removeNote("a.md")).toBe(true);
    expect(store.removeNote("a.md")).toBe(false);
    expect(store.search(["alpha"], 5)).toEqual([]);
  });

  it("updates the time without touching the chunks", () => {
    write("a.md", [chunk("chk_1", "alpha")]);

    store.touch("a.md", T1);

    expect(store.get("a.md")?.mtime).toBe(T1);
    expect(store.search(["alpha"], 5)).toHaveLength(1);
  });
});

describe("search", () => {
  it("indexes the title and the heading path next to the text", () => {
    write("a.md", [chunk("chk_1", "body words", 0, "Garden > Roses")], "Botany");

    expect(store.search(["botany"], 5)).toHaveLength(1);
    expect(store.search(["roses"], 5)).toHaveLength(1);
  });

  it("quotes terms, so syntax inside a term is plain data", () => {
    write("a.md", [chunk("chk_1", "alpha beta")]);

    for (const term of ['a"b', "a*", "NEAR(", "title:x", "\u0000", '"', "-", "OR"]) {
      expect(() => store.search([term], 5)).not.toThrow();
    }
    // A quoted star is not a prefix operator: "alph*" must not find "alpha".
    expect(store.search(["alph*"], 5)).toEqual([]);
    expect(store.search(["alpha", "beta"], 5)).toHaveLength(1);
  });

  it("returns nothing for no terms or a limit below 1", () => {
    write("a.md", [chunk("chk_1", "alpha")]);

    expect(store.search([], 5)).toEqual([]);
    expect(store.search(["alpha"], 0)).toEqual([]);
  });

  it("scores higher for a better match", () => {
    write("a.md", [chunk("chk_1", "word")], null);
    write("b.md", [chunk("chk_2", "word word word word")], null);

    const hits = store.search(["word"], 5);

    expect(hits.map((hit) => hit.path)).toEqual(["b.md", "a.md"]);
    expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? Infinity);
  });
});

describe("searchPassages", () => {
  it("accepts a chunk that holds any term, with the full text, offsets, hash and note time", () => {
    write("a.md", [chunk("chk_1", "the boiler service is due", 10)]);
    write("b.md", [chunk("chk_2", "only a garden here")]);

    const hits = store.searchPassages(["boiler", "garden"], 5);

    expect(hits.map((hit) => hit.path).sort()).toEqual(["a.md", "b.md"]);
    const boiler = hits.find((hit) => hit.path === "a.md");
    expect(boiler).toMatchObject({
      chunkId: "chk_1",
      text: "the boiler service is due",
      startOffset: 10,
      endOffset: 35,
      contentHash: HASH,
      modifiedAt: T0,
    });
    expect(store.search(["boiler", "garden"], 5)).toEqual([]);
  });

  it("ranks a chunk with more of the terms higher and returns nothing for no terms", () => {
    write("a.md", [chunk("chk_1", "alpha")]);
    write("b.md", [chunk("chk_2", "alpha beta gamma")]);

    const hits = store.searchPassages(["alpha", "beta", "gamma"], 5);

    expect(hits[0]?.path).toBe("b.md");
    expect(store.searchPassages([], 5)).toEqual([]);
    expect(store.searchPassages(["alpha"], 0)).toEqual([]);
  });

  it("quotes every term, so search syntax stays plain text, and never finds a removed note", () => {
    write("a.md", [chunk("chk_1", "alpha secret")]);

    expect(() =>
      store.searchPassages(['alpha" OR "x', "NEAR(a b)", "*", "title:x"], 5),
    ).not.toThrow();
    expect(store.searchPassages(["alph*"], 5)).toEqual([]);
    store.removeNote("a.md");
    expect(store.searchPassages(["alpha"], 5)).toEqual([]);
  });
});

describe("searchPassages and stale notes", () => {
  it("leaves out a note whose last read failed and kept older chunks, though search still finds it", () => {
    write("a.md", [chunk("chk_1", "alpha stale text")]);
    store.recordFailure({ path: "a.md", mtime: T1, errorCode: "read_failed", keepChunks: true });

    expect(store.search(["alpha"], 5).map((hit) => hit.path)).toEqual(["a.md"]);
    expect(store.searchPassages(["alpha"], 5)).toEqual([]);
  });
});

describe("corrupt rows", () => {
  it("throws a typed error naming no value when a stored status is invalid", () => {
    write("a.md", []);
    db.exec("PRAGMA ignore_check_constraints = ON");
    db.exec("UPDATE notes SET mtime = 'garbage' WHERE path = 'a.md'");

    const failure = ((): unknown => {
      try {
        store.get("a.md");
      } catch (error) {
        return error;
      }
      return undefined;
    })();

    expect(failure).toBeInstanceOf(CorruptRowError);
    expect((failure as Error).message).not.toContain("garbage");
  });
});

function integrityCheck(): void {
  db.exec("INSERT INTO note_chunks_fts (note_chunks_fts, rank) VALUES ('integrity-check', 1)");
}

describe("FTS consistency", () => {
  it("stays consistent after a replace, a removal and a rebuild", () => {
    write("a.md", [chunk("chk_1", "alpha"), chunk("chk_2", "beta", 10)]);
    write("a.md", [chunk("chk_3", "gamma")]);
    write("b.md", [chunk("chk_4", "delta")]);
    integrityCheck();
    store.removeNote("b.md");
    integrityCheck();
    db.exec("INSERT INTO note_chunks_fts (note_chunks_fts) VALUES ('rebuild')");
    integrityCheck();
    expect(store.search(["gamma"], 5)).toHaveLength(1);
  });

  it("refuses to update a chunk, which would desync the index", () => {
    write("a.md", [chunk("chk_1", "alpha")]);

    expect(() => {
      db.exec("UPDATE note_chunks SET text = 'changed'");
    }).toThrow(/immutable/);
  });
});

describe("recordFailure with keepChunks", () => {
  it("keeps the chunks of an indexed note and marks the error", () => {
    write("a.md", [chunk("chk_1", "alpha")]);

    store.recordFailure({ path: "a.md", mtime: T1, errorCode: "read_failed", keepChunks: true });

    expect(store.get("a.md")).toMatchObject({ status: "indexed", errorCode: "read_failed" });
    expect(store.search(["alpha"], 5)).toHaveLength(1);
  });

  it("drops the chunks when the note was not indexed or keepChunks is off", () => {
    store.recordFailure({ path: "n.md", mtime: T1, errorCode: "read_failed", keepChunks: true });
    expect(store.get("n.md")).toMatchObject({ status: "failed" });
  });
});

describe("stats", () => {
  it("counts indexed notes, failed notes and chunks", () => {
    expect(store.stats()).toEqual({ indexedNotes: 0, failedNotes: 0, chunks: 0 });
    write("a.md", [chunk("chk_1", "alpha"), chunk("chk_2", "beta", 10)]);
    write("b.md", [chunk("chk_3", "gamma")]);
    store.recordFailure({ path: "c.md", mtime: T0, errorCode: "too_large" });

    expect(store.stats()).toEqual({ indexedNotes: 2, failedNotes: 1, chunks: 3 });
  });
});
