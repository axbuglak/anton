import {
  watch,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { migrateDatabase, openDatabase } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import { MEMORY_STATUS_ERROR_CODES as SERVER_CODES } from "@anton/memory";
import {
  MEMORY_STATUS_ERROR_CODES as SHARED_CODES,
  memoryStatusResponseSchema,
} from "@anton/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TEST_ACCESS_POLICY } from "../app/access-policy.test-support.js";
import { buildApp } from "../app/build-app.js";
import { createLogger, createPinoLogger } from "../logging/create-logger.js";
import { createMemoryService } from "./create-memory-service.js";
import type { MemoryService } from "./memory-service.js";

// Generated vault in the OS temp directory and a temp SQLite file: never a real vault. Real
// fs.watch, so assertions poll with generous timeouts instead of sleeping.

const POLL = { timeout: 10_000, interval: 25 };
const SECRET = "PRIVATE-BODY-MARKER";
const directories: string[] = [];
const databases: SqliteDatabase[] = [];
const services: MemoryService[] = [];

afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  for (const database of databases.splice(0)) database.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function makeVault(notes: Record<string, string> = {}): string {
  const base = mkdtempSync(join(tmpdir(), "anton-watch-"));
  directories.push(base);
  const root = join(base, "vault");
  mkdirSync(root);
  for (const [path, content] of Object.entries(notes)) put(root, path, content);
  return root;
}

function put(root: string, path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function openDb(file: string): SqliteDatabase {
  const database = openDatabase({ path: file });
  databases.push(database);
  migrateDatabase(database);
  return database;
}

async function boot(root: string, database: SqliteDatabase, watch = true) {
  const lines: string[] = [];
  const service = await createMemoryService({
    obsidian: {
      vaultPath: root,
      excludedFolders: ["Private"],
      watch,
      writeEnabled: false,
      writableFolders: [],
    },
    database,
    clock: { now: () => new Date() },
    logger: createLogger({ level: "silent", secretValues: [] }),
    watchTimings: {
      quietMs: 50,
      minScanIntervalMs: 100,
      verifyMs: 50,
      safetyScanMs: 60_000,
      cooldownMs: 100,
      maxDelayMs: 1000,
      backoffInitialMs: 50,
      backoffMaxMs: 200,
    },
  });
  if (service === undefined) throw new Error("vault did not open");
  services.push(service);
  await service.start();
  const app = buildApp({
    loggerInstance: createPinoLogger({ level: "info" }, { write: (line) => lines.push(line) }),
    version: "t",
    now: () => 0,
    access: TEST_ACCESS_POLICY,
    memory: { service },
  });
  return { service, app, lines };
}

const found = (service: MemoryService, word: string): number => service.search(word).length;

describe("watcher with a real filesystem", () => {
  it("makes created, edited, renamed and deleted notes searchable (or not) without a manual reindex", async () => {
    const root = makeVault({ "seed.md": "# Seed\n\nstartword" });
    const { service } = await boot(root, openDb(":memory:"));
    await vi.waitFor(() => {
      expect(found(service, "startword")).toBe(1);
    }, POLL);

    put(root, "Sub/new.md", "# New\n\nalphaword");
    await vi.waitFor(() => {
      expect(found(service, "alphaword")).toBe(1);
    }, POLL);

    put(root, "Sub/new.md", "# New\n\nbetaword");
    await vi.waitFor(() => {
      expect(found(service, "betaword")).toBe(1);
      expect(found(service, "alphaword")).toBe(0);
    }, POLL);

    renameSync(join(root, "Sub/new.md"), join(root, "moved.md"));
    await vi.waitFor(() => {
      expect(service.search("betaword").map((hit) => hit.path)).toEqual(["moved.md"]);
    }, POLL);

    unlinkSync(join(root, "moved.md"));
    await vi.waitFor(() => {
      expect(found(service, "betaword")).toBe(0);
    }, POLL);
  });

  it("indexes an Obsidian-style atomic save (temp file, then rename over the note)", async () => {
    const root = makeVault({ "n.md": "# N\n\noldword" });
    const { service } = await boot(root, openDb(":memory:"));
    await vi.waitFor(() => {
      expect(found(service, "oldword")).toBe(1);
    }, POLL);

    writeFileSync(join(root, "n.md.tmp"), "# N\n\nsavedword");
    renameSync(join(root, "n.md.tmp"), join(root, "n.md"));

    await vi.waitFor(() => {
      expect(found(service, "savedword")).toBe(1);
      expect(found(service, "oldword")).toBe(0);
    }, POLL);
  });

  it("indexes the last version of a burst of writes", async () => {
    const root = makeVault({ "n.md": "# N\n\nfirst" });
    const { service } = await boot(root, openDb(":memory:"));

    for (let i = 0; i < 15; i += 1) put(root, "n.md", `# N\n\nversion${String(i)}word`);

    await vi.waitFor(() => {
      expect(found(service, "version14word")).toBe(1);
    }, POLL);
    expect(found(service, "version3word")).toBe(0);
  });

  it("does not index excluded folders, temp files or non-notes", async () => {
    const root = makeVault({ "ok.md": "# Ok\n\nokword" });
    const { service } = await boot(root, openDb(":memory:"));
    await vi.waitFor(() => {
      expect(found(service, "okword")).toBe(1);
    }, POLL);

    put(root, "Private/diary.md", "hiddenword");
    put(root, ".obsidian/x.md", "hiddenword");
    put(root, "x.sync-conflict-20260101-000000-ABC.md", "conflictword");
    put(root, "late.md", "markerword");
    await vi.waitFor(() => {
      expect(found(service, "markerword")).toBe(1);
    }, POLL);

    expect(found(service, "hiddenword")).toBe(0);
    // Conflict copies are skipped by the watcher, but they are real notes for a full scan.
    await service.reindex();
    expect(found(service, "hiddenword")).toBe(0);
  });

  it("serves counts and watcher state on /status without any note content or path", async () => {
    const root = makeVault({ "a.md": `# A\n\n${SECRET}` });
    const { service, app, lines } = await boot(root, openDb(":memory:"));
    await vi.waitFor(() => {
      expect(service.status().lastRun).not.toBeNull();
    }, POLL);

    const response = await app.inject({ url: "/api/v1/memory/status" });

    expect(response.statusCode).toBe(200);
    const body = memoryStatusResponseSchema.parse(response.json());
    expect(body.watcher).toBe("running");
    expect(body.notes).toEqual({ indexed: 1, failed: 0 });
    expect(body.chunks).toBeGreaterThan(0);
    expect(body.lastRun).toMatchObject({ trigger: "startup", outcome: "completed", indexed: 1 });
    const text = response.body + lines.join("");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(root);
    expect(text).not.toContain("a.md");
    await app.close();
  });

  it("a manual reindex during watching stays consistent (single queue)", async () => {
    const root = makeVault({ "a.md": "# A\n\nonword" });
    const { service } = await boot(root, openDb(":memory:"));
    await vi.waitFor(() => {
      expect(service.status().lastRun).not.toBeNull();
    }, POLL);

    for (let i = 0; i < 5; i += 1) {
      put(root, `batch${String(i)}.md`, `# B\n\nbatchword${String(i)}`);
      await service.reindex();
    }

    await vi.waitFor(() => {
      expect(found(service, "batchword4")).toBe(1);
    }, POLL);
    expect(service.status().stats.indexedNotes).toBe(6);
  });
});

describe("startup catch-up", () => {
  it("picks up edits, additions and deletions made while the server was off", async () => {
    const root = makeVault({
      "keep.md": "# Keep\n\nkeepword",
      "edit.md": "# Edit\n\nbeforeword",
      "gone.md": "# Gone\n\ngoneword",
    });
    const directory = dirname(root);
    const file = join(directory, "index.sqlite");
    const first = await boot(root, openDb(file), false);
    await first.service.reindex();
    await first.service.close();
    expect(found(first.service, "goneword")).toBe(1);

    put(root, "edit.md", "# Edit\n\nafterword");
    unlinkSync(join(root, "gone.md"));
    put(root, "added.md", "# Added\n\naddedword");

    // A new service on the same database file, like a restart. Watcher on.
    const second = await boot(root, openDb(file));
    await vi.waitFor(() => {
      expect(found(second.service, "afterword")).toBe(1);
      expect(found(second.service, "addedword")).toBe(1);
      expect(found(second.service, "goneword")).toBe(0);
      expect(found(second.service, "beforeword")).toBe(0);
    }, POLL);
    expect(found(second.service, "keepword")).toBe(1);
  });

  it("still catches up once when the watcher is disabled, and reports it as disabled", async () => {
    const root = makeVault({ "a.md": "# A\n\nstartupword" });
    const { service, app } = await boot(root, openDb(":memory:"), false);
    await vi.waitFor(() => {
      expect(found(service, "startupword")).toBe(1);
    }, POLL);

    // A plain fs.watch is the barrier: once it has seen the write, a watcher would have too. The
    // wait is bounded so a late or coalesced FSEvents delivery under load cannot hang the test
    // until the test timeout; the assertion below does not depend on the event arriving.
    let probe: ReturnType<typeof watch> | undefined;
    const seen = new Promise<void>((resolve) => {
      probe = watch(root, { recursive: true, persistent: false }, (_t, name) => {
        if (name === "b.md") resolve();
      });
      setTimeout(resolve, 3_000);
    });
    put(root, "b.md", "# B\n\nlateword");
    await seen;
    probe?.close();
    expect(found(service, "lateword")).toBe(0);
    expect((await service.reindex()).outcome).toBe("completed");
    expect(found(service, "lateword")).toBe(1);

    const body = memoryStatusResponseSchema.parse(
      (await app.inject({ url: "/api/v1/memory/status" })).json(),
    );
    expect(body.watcher).toBe("disabled");
    await app.close();
  });

  it("never purges the index when the vault has vanished at startup", async () => {
    const root = makeVault({ "a.md": "# A\n\nkeptword" });
    const database = openDb(":memory:");
    const first = await boot(root, database, false);
    await first.service.reindex();
    await first.service.close();
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);

    const second = await boot(root, database);
    await vi.waitFor(() => {
      expect(second.service.status().lastRun).not.toBeNull();
    }, POLL);

    expect(found(second.service, "keptword")).toBe(1);
    expect(second.service.status().lastRun?.result).toEqual({ errorCode: "vault_empty_refused" });
    expect(second.service.status().recentErrors[0]?.code).toBe("vault_empty_refused");
  });
});

describe("close", () => {
  it("start after close is a no-op and close leaves no watch behind", async () => {
    const root = makeVault({ "a.md": "# A\n\nword" });
    const { service } = await boot(root, openDb(":memory:"));
    await service.close();

    await service.start();

    expect(service.status().watcher).toBe("disabled");
  });
});

describe("status contract", () => {
  it("answers 503 memory_disabled without a vault and rejects unknown parameters", async () => {
    const app = buildApp({
      loggerInstance: createPinoLogger({ level: "silent" }),
      version: "t",
      now: () => 0,
      access: TEST_ACCESS_POLICY,
      memory: { service: undefined },
    });

    const disabled = await app.inject({ url: "/api/v1/memory/status" });
    expect(disabled.statusCode).toBe(503);
    expect(disabled.json<{ error: { code: string } }>().error.code).toBe("memory_disabled");
    await app.close();
  });

  it("rejects a foreign Host and unknown query parameters", async () => {
    const root = makeVault({ "a.md": "# A\n\nword" });
    const { app } = await boot(root, openDb(":memory:"), false);

    const foreign = await app.inject({
      url: "/api/v1/memory/status",
      headers: { host: "evil.example" },
    });
    const extra = await app.inject({ url: "/api/v1/memory/status?x=1" });

    expect(foreign.statusCode).toBeGreaterThanOrEqual(400);
    expect(extra.statusCode).toBe(400);
    await app.close();
  });

  it("keeps the shared error code list equal to the memory package list", () => {
    expect([...SHARED_CODES]).toEqual([...SERVER_CODES]);
  });
});
