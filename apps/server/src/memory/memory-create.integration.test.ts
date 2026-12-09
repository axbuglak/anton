import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateDatabase, openDatabase } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../logging/create-logger.js";
import { createMemoryService } from "./create-memory-service.js";
import type { MemoryService } from "./memory-service.js";

// Real fs.watch on a generated vault: the watcher also sees the note Anton just created. The
// serialized indexer must coalesce, so the note is indexed once and stays one row.

const POLL = { timeout: 10_000, interval: 25 };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function boot(
  writes: boolean,
  folders: string[] = ["Anton/Inbox"],
): Promise<{ service: MemoryService; root: string; db: SqliteDatabase }> {
  const base = mkdtempSync(join(tmpdir(), "anton-create-watch-"));
  const root = join(base, "vault");
  mkdirSync(join(root, "Anton"), { recursive: true });
  writeFileSync(join(root, "Seed.md"), "# Seed\n\nstartword");
  const db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
  const service = await createMemoryService({
    obsidian: {
      vaultPath: root,
      excludedFolders: [],
      watch: true,
      writeEnabled: writes,
      writableFolders: folders,
    },
    database: db,
    clock: { now: () => new Date() },
    logger: createLogger({ level: "silent", secretValues: [] }),
    watchTimings: {
      quietMs: 50,
      minScanIntervalMs: 100,
      verifyMs: 50,
      safetyScanMs: 60_000,
      cooldownMs: 100,
    },
  });
  if (service === undefined) throw new Error("vault did not open");
  cleanups.push(async () => {
    await service.close();
    db.close();
    rmSync(base, { recursive: true, force: true });
  });
  await service.start();
  await vi.waitFor(() => {
    expect(service.search("startword")).toHaveLength(1);
  }, POLL);
  return { service, root, db };
}

describe("note creation with a running watcher", () => {
  it("has no createNote unless the switch and a folder are set", async () => {
    const { service } = await boot(false);
    expect(service.createNote).toBeUndefined();
  });

  it("has no createNote with the switch on but no writable folder", async () => {
    const { service } = await boot(true, []);
    expect(service.createNote).toBeUndefined();
  });

  it("indexes the created note once and keeps one row after the watcher has seen it", async () => {
    const { service, root, db } = await boot(true);
    const created = await service.createNote?.({
      folder: "Anton/Inbox",
      title: "Idea",
      content: "---\ncreated_by: anton\n---\n\n# Idea\n\nglockenspiel",
    });
    expect(created).toMatchObject({
      path: "Anton/Inbox/Idea.md",
      suffixAdded: false,
      indexed: true,
    });
    expect(service.search("glockenspiel")).toHaveLength(1);

    // Prove the watcher is alive and has processed events after the create: a user note written
    // afterwards becomes searchable only through the watcher (no manual reindex runs here).
    writeFileSync(join(root, "Marker.md"), "# Marker\n\nxylophone");
    await vi.waitFor(() => {
      expect(service.search("xylophone")).toHaveLength(1);
    }, POLL);
    await vi.waitFor(() => {
      expect(service.status().watcher).not.toBe("disabled");
    }, POLL);
    expect(service.search("glockenspiel")).toHaveLength(1);
    const chunkRows = db
      .prepare("SELECT count(*) AS n FROM note_chunks WHERE note_path = 'Anton/Inbox/Idea.md'")
      .get();
    expect(chunkRows).toEqual({ n: 1 });
    const rows = db.prepare("SELECT path, status FROM notes WHERE path LIKE 'Anton/%'").all();
    expect(rows).toEqual([{ path: "Anton/Inbox/Idea.md", status: "indexed" }]);
    expect(readdirSync(join(root, "Anton/Inbox"))).toEqual(["Idea.md"]);
    expect(service.status().recentErrors).toEqual([]);
  });

  it("25 concurrent creates give 25 distinct indexed notes", async () => {
    const { service, db } = await boot(true);
    const create = service.createNote;
    if (create === undefined) throw new Error("createNote missing");
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        create({
          folder: "Anton/Inbox",
          title: "Same",
          content: `# Same\n\nbody${String(index)}x`,
        }),
      ),
    );
    expect(new Set(results.map((result) => result.path)).size).toBe(25);
    const row = db.prepare("SELECT count(*) AS n FROM notes WHERE path LIKE 'Anton/Inbox/%'").get();
    expect(row).toEqual({ n: 25 });
  }, 60_000);
});
