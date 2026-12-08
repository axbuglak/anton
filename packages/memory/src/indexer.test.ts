import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryIndexError } from "./errors.js";
import { INDEX_VERSION, createIndexer } from "./indexer.js";
import { createSearchService } from "./search-service.js";
import {
  createFakeVault,
  createIndexFixture,
  ftsIntegrityCheck,
  paragraphAnalyzer,
  type FakeVault,
  type IndexFixture,
} from "./testing/memory-fixtures.js";

const open: IndexFixture[] = [];

function setup(maxNotesPerRun?: number): {
  vault: FakeVault;
  fixture: IndexFixture;
  indexer: ReturnType<typeof createIndexer>;
  yieldControl: ReturnType<typeof vi.fn>;
} {
  const vault = createFakeVault();
  const fixture = createIndexFixture();
  open.push(fixture);
  const yieldControl = vi.fn(() => Promise.resolve());
  const indexer = createIndexer({
    source: vault,
    analyzer: paragraphAnalyzer,
    store: fixture.store,
    yieldControl,
    ...(maxNotesPerRun === undefined ? {} : { maxNotesPerRun }),
  });
  return { vault, fixture, indexer, yieldControl };
}

afterEach(() => {
  for (const fixture of open.splice(0)) fixture.db.close();
});

function seed(vault: FakeVault): void {
  vault.set("a.md", "# Alpha\n\nfirst paragraph about gardening\n\nsecond paragraph about cooking");
  vault.set("sub/b.md", "# Beta\n\nZebra stripes");
  vault.set("c.md", "plain text without title");
}

describe("rebuildAll", () => {
  it("indexes every note and counts them", async () => {
    const { vault, indexer, fixture } = setup();
    seed(vault);

    const summary = await indexer.rebuildAll();

    expect(summary).toEqual({
      indexed: 3,
      unchanged: 0,
      removed: 0,
      failed: 0,
      skippedDeletion: false,
    });
    expect(fixture.store.list().map((note) => note.path)).toEqual(["a.md", "c.md", "sub/b.md"]);
  });

  it("skips unchanged notes on the second run", async () => {
    const { vault, indexer } = setup();
    seed(vault);
    await indexer.rebuildAll();

    const summary = await indexer.rebuildAll();

    expect(summary).toEqual({
      indexed: 0,
      unchanged: 3,
      removed: 0,
      failed: 0,
      skippedDeletion: false,
    });
  });

  it("replaces the chunks of a changed note and removes the old text from search", async () => {
    const { vault, indexer, fixture } = setup();
    seed(vault);
    await indexer.rebuildAll();
    vault.set("a.md", "# Alpha\n\nnow about astronomy only");

    const summary = await indexer.rebuildAll();
    const search = createSearchService(fixture.store);

    expect(summary.indexed).toBe(1);
    expect(search.search("gardening")).toEqual([]);
    expect(search.search("astronomy").map((hit) => hit.path)).toEqual(["a.md"]);
  });

  it("removes notes that left the vault", async () => {
    const { vault, indexer, fixture } = setup();
    seed(vault);
    await indexer.rebuildAll();
    vault.delete("sub/b.md");

    const summary = await indexer.rebuildAll();

    expect(summary).toEqual({
      indexed: 0,
      unchanged: 2,
      removed: 1,
      failed: 0,
      skippedDeletion: false,
    });
    expect(createSearchService(fixture.store).search("zebra")).toEqual([]);
    expect(fixture.store.get("sub/b.md")).toBeNull();
  });

  it("records a bad note and goes on with the rest", async () => {
    const { vault, indexer, fixture } = setup();
    seed(vault);
    vault.set("big.md", "irrelevant");
    vault.failRead("big.md", "too_large");
    vault.set("broken.md", "POISON secret-body-text");
    vault.set("io.md", "x");
    vault.failRead("io.md", "read_failed");

    const summary = await indexer.rebuildAll();

    expect(summary).toEqual({
      indexed: 3,
      unchanged: 0,
      removed: 0,
      failed: 3,
      skippedDeletion: false,
    });
    expect(fixture.store.get("big.md")).toMatchObject({ status: "failed", errorCode: "too_large" });
    expect(fixture.store.get("broken.md")).toMatchObject({
      status: "failed",
      errorCode: "analysis_failed",
    });
    expect(fixture.store.get("io.md")).toMatchObject({
      status: "failed",
      errorCode: "read_failed",
    });
  });

  it("never stores note text in an error record", async () => {
    const { vault, indexer, fixture } = setup();
    vault.set("broken.md", "POISON secret-body-text");

    await indexer.rebuildAll();

    const dump = JSON.stringify(fixture.db.prepare("SELECT * FROM notes").all());
    expect(dump).not.toContain("secret-body-text");
  });

  it("retries a failed note on the next run and clears the failure when it is fixed", async () => {
    const { vault, indexer, fixture } = setup();
    vault.set("broken.md", "POISON x");
    await indexer.rebuildAll();
    vault.set("broken.md", "# Fixed\n\nreadable now");

    const summary = await indexer.rebuildAll();

    expect(summary.indexed).toBe(1);
    expect(fixture.store.get("broken.md")).toMatchObject({ status: "indexed", errorCode: null });
  });

  it("removes a note that became unreadable by policy", async () => {
    const { vault, indexer, fixture } = setup();
    vault.set("a.md", "# A\n\ntext");
    await indexer.rebuildAll();
    vault.delete("a.md");

    expect(await indexer.indexNote("a.md")).toBe("removed");
    expect(fixture.store.get("a.md")).toBeNull();
  });

  it("yields between notes", async () => {
    const { vault, indexer, yieldControl } = setup();
    seed(vault);

    await indexer.rebuildAll();

    expect(yieldControl).toHaveBeenCalledTimes(3);
  });

  it("refuses a vault above the per-run cap and changes nothing", async () => {
    const { vault, indexer, fixture } = setup(2);
    seed(vault);

    await expect(indexer.rebuildAll()).rejects.toMatchObject({ code: "too_many_notes" });
    expect(fixture.store.list()).toEqual([]);
  });

  it.each([
    ["too_many_notes", "too_many_notes"],
    ["too_deep", "too_deep"],
    ["unavailable", "vault_unavailable"],
  ] as const)(
    "maps a listing failure %s to run error %s and keeps the index",
    async (source, run) => {
      const { vault, indexer, fixture } = setup();
      seed(vault);
      await indexer.rebuildAll();
      vault.failList(source);

      const failure = await indexer.rebuildAll().catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(MemoryIndexError);
      expect(failure).toMatchObject({ code: run });
      expect(fixture.store.list()).toHaveLength(3);
    },
  );
});

describe("rebuild equals incremental", () => {
  it("gives the same search results as indexing note by note", async () => {
    const full = setup();
    seed(full.vault);
    await full.indexer.rebuildAll();

    const step = setup();
    seed(step.vault);
    for (const path of ["sub/b.md", "a.md", "c.md"]) await step.indexer.indexNote(path);

    for (const query of ["gardening", "zebra", "paragraph", "plain text"]) {
      expect(createSearchService(step.fixture.store).search(query)).toEqual(
        createSearchService(full.fixture.store).search(query),
      );
    }
  });

  it("gives the same results after the derived tables are emptied and rebuilt", async () => {
    const { vault, indexer, fixture } = setup();
    seed(vault);
    await indexer.rebuildAll();
    const search = createSearchService(fixture.store);
    const before = ["gardening", "paragraph", "zebra"].map((query) => search.search(query));

    fixture.db.exec("DELETE FROM note_chunks; DELETE FROM notes;");
    expect(search.search("gardening")).toEqual([]);
    await indexer.rebuildAll();

    expect(["gardening", "paragraph", "zebra"].map((query) => search.search(query))).toEqual(
      before,
    );
  });

  it("gives the same results after the whole index is dropped and recreated", async () => {
    const { vault, indexer, fixture } = setup();
    seed(vault);
    await indexer.rebuildAll();
    const before = createSearchService(fixture.store).search("paragraph");
    const schema = fixture.db
      .prepare("SELECT sql FROM sqlite_master WHERE name IN ('note_chunks_fts')")
      .all()
      .map((row) => String(row["sql"]));

    fixture.db.exec("DROP TABLE note_chunks_fts");
    fixture.db.exec(schema.join(";"));
    fixture.db.exec("INSERT INTO note_chunks_fts (note_chunks_fts) VALUES ('rebuild')");

    expect(createSearchService(fixture.store).search("paragraph")).toEqual(before);
  });

  it("passes the FTS integrity check after edits and deletions", async () => {
    const { vault, indexer, fixture } = setup();
    seed(vault);
    await indexer.rebuildAll();
    vault.set("a.md", "# Alpha\n\nchanged");
    vault.delete("c.md");
    await indexer.rebuildAll();

    expect(() => {
      ftsIntegrityCheck(fixture.db);
    }).not.toThrow();
  });
});

describe("store failures do not abort a run", () => {
  it("survives a 1100-character path and a bad mtime, then still indexes and deletes", async () => {
    const { vault, indexer, fixture } = setup();
    vault.set("old.md", "# Old\n\nto be deleted");
    await indexer.rebuildAll();
    vault.delete("old.md");
    vault.set(`${"d/".repeat(550)}long.md`, "# L\n\nlong path");
    vault.set("badtime.md", "# B\n\nbad time word", "+275760-09-13T00:00:00.000Z");
    vault.set("z-after.md", "# Z\n\nlater note");

    const summary = await indexer.rebuildAll();

    expect(summary).toMatchObject({ indexed: 2, failed: 1, removed: 1 });
    expect(fixture.store.get("z-after.md")?.status).toBe("indexed");
    expect(fixture.store.get("badtime.md")?.mtime).toBe("1970-01-01T00:00:00.000Z");
    expect(fixture.store.get("old.md")).toBeNull();
  });

  it("records store_failed for a note whose write throws and goes on", async () => {
    const { vault, indexer, fixture } = setup();
    vault.set("a.md", "# A\n\nfirst");
    vault.set("b.md", "# B\n\nsecond");
    const real = fixture.store.replaceNote.bind(fixture.store);
    let calls = 0;
    fixture.store.replaceNote = (write) => {
      calls += 1;
      if (calls === 1) throw new Error("constraint failed for secret-body");
      real(write);
    };

    const summary = await indexer.rebuildAll();

    expect(summary).toMatchObject({ indexed: 1, failed: 1 });
    expect(fixture.store.get("a.md")).toMatchObject({
      status: "failed",
      errorCode: "store_failed",
    });
    expect(fixture.store.get("b.md")?.status).toBe("indexed");
  });

  it("counts a note as failed when recording the failure also throws", async () => {
    const { vault, indexer, fixture } = setup();
    vault.set("a.md", "# A\n\nfirst");
    vault.set("b.md", "# B\n\nsecond");
    fixture.store.replaceNote = () => {
      throw new Error("boom");
    };
    fixture.store.recordFailure = () => {
      throw new Error("boom again");
    };

    await expect(indexer.rebuildAll()).resolves.toMatchObject({ failed: 2 });
  });
});

describe("index version and force", () => {
  it("re-indexes notes indexed under another version", async () => {
    const { vault, indexer, fixture } = setup();
    seed(vault);
    await indexer.rebuildAll();
    fixture.db.exec(`UPDATE notes SET index_version = ${String(INDEX_VERSION + 1)}`);

    expect(await indexer.rebuildAll()).toMatchObject({ indexed: 3, unchanged: 0 });
    expect(fixture.store.get("a.md")?.indexVersion).toBe(INDEX_VERSION);
  });

  it("re-indexes everything on a forced rebuild", async () => {
    const { vault, indexer } = setup();
    seed(vault);
    await indexer.rebuildAll();

    expect(await indexer.rebuildAll({ force: true })).toMatchObject({ indexed: 3, unchanged: 0 });
  });

  it("gives the same results for drop-and-rebuild and a forced rebuild", async () => {
    const a = setup();
    seed(a.vault);
    await a.indexer.rebuildAll();
    await a.indexer.rebuildAll({ force: true });
    const b = setup();
    seed(b.vault);
    await b.indexer.rebuildAll();
    b.fixture.db.exec("DELETE FROM note_chunks; DELETE FROM notes;");
    await b.indexer.rebuildAll();

    for (const query of ["gardening", "paragraph", "zebra"]) {
      expect(createSearchService(a.fixture.store).search(query)).toEqual(
        createSearchService(b.fixture.store).search(query),
      );
    }
    ftsIntegrityCheck(a.fixture.db);
    ftsIntegrityCheck(b.fixture.db);
  });
});

describe("data-loss safety", () => {
  it("refuses an empty listing while the index has notes, and a force allows it", async () => {
    const { vault, indexer, fixture } = setup();
    seed(vault);
    await indexer.rebuildAll();
    for (const path of ["a.md", "c.md", "sub/b.md"]) vault.delete(path);

    await expect(indexer.rebuildAll()).rejects.toMatchObject({ code: "vault_empty_refused" });
    expect(fixture.store.list()).toHaveLength(3);

    expect(await indexer.rebuildAll({ force: true })).toMatchObject({ removed: 3 });
    expect(fixture.store.list()).toHaveLength(0);
  });

  it("skips the deletion pass when a directory could not be read", async () => {
    const { vault, indexer, fixture } = setup();
    seed(vault);
    await indexer.rebuildAll();
    vault.delete("sub/b.md");
    vault.setIncomplete(true);

    const summary = await indexer.rebuildAll();

    expect(summary).toMatchObject({ removed: 0, skippedDeletion: true });
    expect(fixture.store.get("sub/b.md")).not.toBeNull();
  });

  it("keeps the chunks of an indexed note after a transient read failure", async () => {
    const { vault, indexer, fixture } = setup();
    seed(vault);
    await indexer.rebuildAll();
    vault.failRead("a.md", "read_failed");

    expect(await indexer.indexNote("a.md")).toBe("failed");

    expect(fixture.store.get("a.md")).toMatchObject({
      status: "indexed",
      errorCode: "read_failed",
    });
    expect(createSearchService(fixture.store).search("gardening")).toHaveLength(1);
  });

  it("clears the stale marker when the note reads again", async () => {
    const { vault, indexer, fixture } = setup();
    vault.set("a.md", "# A\n\ntext");
    await indexer.rebuildAll();
    vault.failRead("a.md", "read_failed");
    await indexer.indexNote("a.md");

    const healthy = createFakeVault();
    healthy.set("a.md", "# A\n\ntext");
    const again = createIndexer({
      source: healthy,
      analyzer: paragraphAnalyzer,
      store: fixture.store,
      yieldControl: () => Promise.resolve(),
    });
    await again.indexNote("a.md");

    expect(fixture.store.get("a.md")?.errorCode).toBeNull();
  });

  it("removes the chunks of a note that became excluded", async () => {
    const { vault, indexer, fixture } = setup();
    seed(vault);
    await indexer.rebuildAll();
    vault.delete("a.md");

    expect(await indexer.indexNote("a.md")).toBe("removed");
    expect(createSearchService(fixture.store).search("gardening")).toEqual([]);
  });

  it("purgeRemoved drops rows that are not listed and refuses on an empty listing", async () => {
    const { vault, indexer, fixture } = setup();
    seed(vault);
    await indexer.rebuildAll();
    vault.delete("sub/b.md");

    expect(await indexer.purgeRemoved()).toEqual({ removed: 1, skippedDeletion: false });
    expect(fixture.store.get("sub/b.md")).toBeNull();

    vault.delete("a.md");
    vault.delete("c.md");
    await expect(indexer.purgeRemoved()).rejects.toMatchObject({ code: "vault_empty_refused" });
  });
});

describe("shrink guard and gone notes", () => {
  function many(vault: FakeVault, count: number): void {
    for (let i = 0; i < count; i += 1)
      vault.set(`n${String(i)}.md`, `# N${String(i)}\n\nword${String(i)}`);
  }

  it("skips the deletion pass when more than half of 20 or more notes vanish, unless forced", async () => {
    const { vault, indexer, fixture } = setup();
    many(vault, 30);
    await indexer.rebuildAll();
    for (let i = 0; i < 20; i += 1) vault.delete(`n${String(i)}.md`);

    const guarded = await indexer.rebuildAll();
    expect(guarded.skippedDeletion).toBe(true);
    expect(guarded.removed).toBe(0);
    expect(fixture.store.list()).toHaveLength(30);

    const forced = await indexer.rebuildAll({ force: true });
    expect(forced.removed).toBe(20);
    expect(fixture.store.list()).toHaveLength(10);
  });

  it("still removes a small or minor deletion", async () => {
    const { vault, indexer, fixture } = setup();
    many(vault, 30);
    await indexer.rebuildAll();
    for (let i = 0; i < 5; i += 1) vault.delete(`n${String(i)}.md`);

    expect((await indexer.rebuildAll()).removed).toBe(5);
    expect(fixture.store.list()).toHaveLength(25);
  });

  it("keepIfGone leaves the row and reports missing; without it the row is removed", async () => {
    const { vault, indexer, fixture } = setup();
    vault.set("a.md", "# A\n\nalpha");
    await indexer.indexNote("a.md");
    vault.delete("a.md");

    expect(await indexer.indexNote("a.md", { keepIfGone: true })).toBe("missing");
    expect(fixture.store.get("a.md")).not.toBeNull();
    expect(await indexer.indexNote("a.md")).toBe("removed");
    expect(fixture.store.get("a.md")).toBeNull();
  });

  it("stops between notes when aborted and skips deletion", async () => {
    const { vault, indexer } = setup();
    many(vault, 5);
    const controller = new AbortController();
    controller.abort();

    const result = await indexer.rebuildAll({ signal: controller.signal });

    expect(result).toMatchObject({ indexed: 0, skippedDeletion: true });
  });
});
