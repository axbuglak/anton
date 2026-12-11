import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { migrateDatabase, openDatabase } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import { memoryReindexResponseSchema, memorySearchResponseSchema } from "@anton/shared";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_ACCESS_POLICY } from "../app/access-policy.test-support.js";
import { buildApp } from "../app/build-app.js";
import type { ErrorBody } from "../app/error-handling.js";
import { createLogger, createPinoLogger } from "../logging/create-logger.js";
import { createMemoryService } from "./create-memory-service.js";
import { assembleMemoryService } from "./memory-service.js";

// Generated vault and in-memory database only: never a real vault or database.

const SECRET = "PRIVATE-BODY-MARKER";
const directories: string[] = [];
const databases: SqliteDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function makeVault(notes: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "anton-memory-flow-"));
  directories.push(root);
  for (const [path, content] of Object.entries(notes)) {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
  return root;
}

async function serve(vaultPath: string | undefined, excluded: string[] = []) {
  const database = openDatabase({ path: ":memory:" });
  databases.push(database);
  migrateDatabase(database);
  const lines: string[] = [];
  const service = await createMemoryService({
    obsidian: {
      vaultPath,
      excludedFolders: excluded,
      watch: false,
      writeEnabled: false,
      writableFolders: [],
    },
    database,
    clock: { now: () => new Date() },
    logger: createLogger({ level: "silent", secretValues: [] }),
  });
  const app = buildApp({
    loggerInstance: createPinoLogger({ level: "info" }, { write: (line) => lines.push(line) }),
    version: "t",
    now: () => 0,
    access: TEST_ACCESS_POLICY,
    memory: { service },
  });
  return { app, lines, service, database };
}

const VAULT = {
  "Garden.md": `# Garden\n\nTomatoes need sun. ${SECRET}\n\n## Roses\n\nRoses prefer shade.`,
  "Dom/Mädchen.md": "# Haus\n\nDas Mädchen liest ein Buch.",
  "Нотатки/Київ.md": "# Київ\n\nПривіт, Київ! Це нотатка.",
  ".obsidian/config.md": "volcano must stay hidden",
  "Private/diary.md": "volcano diary entry",
};

describe("memory routes with a generated vault", () => {
  it("reindexes, answers counts only, and searches in German and Ukrainian", async () => {
    const root = makeVault(VAULT);
    const { app } = await serve(root, ["Private"]);

    const reindex = await app.inject({ method: "POST", url: "/api/v1/memory/reindex" });

    expect(reindex.statusCode).toBe(200);
    expect(memoryReindexResponseSchema.parse(reindex.json())).toEqual({
      outcome: "completed",
      indexed: 3,
      unchanged: 0,
      removed: 0,
      failed: 0,
      skippedDeletion: false,
    });
    expect(reindex.body).not.toContain(SECRET);
    expect(reindex.body).not.toContain(root);

    const german = await app.inject({ url: "/api/v1/memory/search?q=madchen" });
    expect(memorySearchResponseSchema.parse(german.json()).hits[0]?.path).toBe("Dom/Mädchen.md");
    const ukrainian = await app.inject({
      url: `/api/v1/memory/search?q=${encodeURIComponent("ПРИВІТ")}`,
    });
    expect(memorySearchResponseSchema.parse(ukrainian.json()).hits[0]?.path).toBe(
      "Нотатки/Київ.md",
    );
    await app.close();
  });

  it("never finds excluded or hidden folders", async () => {
    const { app } = await serve(makeVault(VAULT), ["Private"]);
    await app.inject({ method: "POST", url: "/api/v1/memory/reindex" });

    const response = await app.inject({ url: "/api/v1/memory/search?q=volcano" });

    expect(memorySearchResponseSchema.parse(response.json()).hits).toEqual([]);
    await app.close();
  });

  it("returns a second call as unchanged and removes a deleted note", async () => {
    const root = makeVault(VAULT);
    const { app } = await serve(root, ["Private"]);
    await app.inject({ method: "POST", url: "/api/v1/memory/reindex" });
    rmSync(join(root, "Garden.md"));

    const second = await app.inject({ method: "POST", url: "/api/v1/memory/reindex" });

    expect(second.json()).toMatchObject({ outcome: "completed", unchanged: 2, removed: 1 });
    const gone = await app.inject({ url: "/api/v1/memory/search?q=tomatoes" });
    expect(memorySearchResponseSchema.parse(gone.json()).hits).toEqual([]);
    await app.close();
  });

  it("counts a too-large note as failed and indexes the rest", async () => {
    const root = makeVault({ ...VAULT, "huge.md": "x".repeat(1024 * 1024 + 10) });
    const { app, database } = await serve(root, ["Private"]);

    const response = await app.inject({ method: "POST", url: "/api/v1/memory/reindex" });

    expect(response.json()).toMatchObject({ outcome: "completed", indexed: 3, failed: 1 });
    const row = database
      .prepare("SELECT status, error_code FROM notes WHERE path = 'huge.md'")
      .get();
    expect(row).toMatchObject({ status: "failed", error_code: "too_large" });
    await app.close();
  });

  it("is single-flight and releases the lock after a run that rejects", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fail = false;
    const service = assembleMemoryService({
      indexer: {
        indexNote: () => Promise.resolve("indexed"),
        purgeRemoved: () => Promise.resolve({ removed: 0, skippedDeletion: false }),
        async rebuildAll() {
          await gate;
          if (fail) throw new Error("boom");
          return { indexed: 1, unchanged: 0, removed: 0, failed: 0, skippedDeletion: false };
        },
      },
      search: { search: () => [] },
      noteIndex: { searchPassages: () => [] },
      notes: { readNote: () => Promise.reject(new Error("unused")) },
      clock: { now: () => new Date() },
      stats: () => ({ indexedNotes: 0, failedNotes: 0, chunks: 0 }),
    });

    const first = service.reindex();
    const second = await service.reindex();
    expect(second).toEqual({ outcome: "already_running" });
    fail = true;
    release();
    await expect(first).rejects.toThrow("boom");

    fail = false;
    await expect(service.reindex()).resolves.toMatchObject({ outcome: "completed" });
  });

  it("refuses to empty the index for an empty vault unless forced", async () => {
    const root = makeVault(VAULT);
    const { app } = await serve(root, ["Private"]);
    await app.inject({ method: "POST", url: "/api/v1/memory/reindex" });
    for (const name of ["Garden.md", "Dom", "Нотатки"]) {
      rmSync(join(root, name), { recursive: true, force: true });
    }

    const refused = await app.inject({ method: "POST", url: "/api/v1/memory/reindex" });
    expect(refused.statusCode).toBe(503);
    expect(refused.json<ErrorBody>().error.code).toBe("memory_unavailable");

    const forced = await app.inject({ method: "POST", url: "/api/v1/memory/reindex?force=true" });
    expect(forced.json()).toMatchObject({ outcome: "completed", removed: 3 });
    await app.close();
  });

  it("rejects an invalid force value", async () => {
    const { app } = await serve(makeVault(VAULT));

    const response = await app.inject({ method: "POST", url: "/api/v1/memory/reindex?force=yes" });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("purges rows of a folder excluded after indexing when the service starts", async () => {
    const root = makeVault(VAULT);
    const first = await serve(root);
    await first.app.inject({ method: "POST", url: "/api/v1/memory/reindex" });
    const hit = await first.app.inject({ url: "/api/v1/memory/search?q=diary" });
    expect(memorySearchResponseSchema.parse(hit.json()).hits).toHaveLength(1);
    const second = await createMemoryService({
      obsidian: {
        vaultPath: root,
        excludedFolders: ["Private"],
        watch: false,
        writeEnabled: false,
        writableFolders: [],
      },
      database: first.database,
      clock: { now: () => new Date() },
      logger: createLogger({ level: "silent", secretValues: [] }),
    });

    expect(second?.search("diary")).toEqual([]);
    expect(second?.search("tomatoes")).not.toEqual([]);
    await first.app.close();
  });

  it("logs no note text and no vault path", async () => {
    const root = makeVault(VAULT);
    const { app, lines } = await serve(root, ["Private"]);
    await app.inject({ method: "POST", url: "/api/v1/memory/reindex" });
    await app.inject({ url: `/api/v1/memory/search?q=${SECRET}` });
    await app.close();

    const logged = lines.join("\n");
    expect(logged).not.toContain(root);
    expect(logged).not.toContain("Tomatoes need sun");
  });
});

describe("validation", () => {
  it.each([
    ["no q", "/api/v1/memory/search"],
    ["an unknown parameter", "/api/v1/memory/search?q=a&extra=1"],
    ["limit 0", "/api/v1/memory/search?q=a&limit=0"],
    ["limit above the maximum", "/api/v1/memory/search?q=a&limit=51"],
    ["a non-numeric limit", "/api/v1/memory/search?q=a&limit=abc"],
    ["a query over the maximum", `/api/v1/memory/search?q=${"a".repeat(501)}`],
    ["a repeated q", "/api/v1/memory/search?q=a&q=b"],
  ])("rejects %s with validation_failed", async (_name, url) => {
    const { app } = await serve(makeVault(VAULT));

    const response = await app.inject({ url });

    expect(response.statusCode).toBe(400);
    expect(response.json<ErrorBody>().error.code).toBe("validation_failed");
    await app.close();
  });

  it.each(["", "***", "OR", '"', "title:x", "NEAR("])(
    "answers %j with an empty list",
    async (q) => {
      const { app } = await serve(makeVault(VAULT));

      const response = await app.inject({
        url: `/api/v1/memory/search?q=${encodeURIComponent(q)}`,
      });

      expect(response.statusCode).toBe(200);
      expect(memorySearchResponseSchema.parse(response.json()).hits).toEqual([]);
      await app.close();
    },
  );

  it("does not echo the query in an error body", async () => {
    const { app } = await serve(makeVault(VAULT));

    const response = await app.inject({
      url: `/api/v1/memory/search?q=a&limit=${SECRET}`,
    });

    expect(response.body).not.toContain(SECRET);
    await app.close();
  });
});

describe("memory disabled", () => {
  it.each([
    ["POST", "/api/v1/memory/reindex"],
    ["GET", "/api/v1/memory/search?q=a"],
  ] as const)(
    "answers %s %s with 503 memory_disabled when no vault is configured",
    async (method, url) => {
      const { app } = await serve(undefined);

      const response = await app.inject({ method, url });

      expect(response.statusCode).toBe(503);
      expect(response.json<ErrorBody>().error.code).toBe("memory_disabled");
      await app.close();
    },
  );

  it("is also disabled, without throwing, when the configured vault does not exist", async () => {
    const { app } = await serve(join(tmpdir(), "anton-no-such-vault-xyz"));

    const response = await app.inject({ url: "/api/v1/memory/search?q=a" });

    expect(response.statusCode).toBe(503);
    expect(response.json<ErrorBody>().error.code).toBe("memory_disabled");
    await app.close();
  });
});

describe("access policy", () => {
  it("refuses a foreign Origin and a foreign Host", async () => {
    const { app } = await serve(makeVault(VAULT));

    const origin = await app.inject({
      method: "POST",
      url: "/api/v1/memory/reindex",
      headers: { origin: "https://evil.example" },
    });
    const host = await app.inject({
      url: "/api/v1/memory/search?q=a",
      headers: { host: "evil.example" },
    });

    expect(origin.statusCode).toBe(403);
    expect(host.statusCode).toBe(403);
    await app.close();
  });
});

describe("run-level failure", () => {
  it("answers 503 memory_unavailable with fixed text when the vault listing fails", async () => {
    const root = makeVault(VAULT);
    const { app } = await serve(root, ["Private"]);
    rmSync(root, { recursive: true, force: true });

    const response = await app.inject({ method: "POST", url: "/api/v1/memory/reindex" });

    expect(response.statusCode).toBe(503);
    expect(response.json<ErrorBody>().error.code).toBe("memory_unavailable");
    expect(response.body).not.toContain(root);
    await app.close();
  });
});

describe("a switched-off Obsidian integration (P7-06, ADR-0056)", () => {
  it("answers 409 integration_disabled on search, status and reindex, and works again after start", async () => {
    const root = makeVault(VAULT);
    const { app, service } = await serve(root);
    if (service === undefined) throw new Error("no vault");
    await app.inject({ method: "POST", url: "/api/v1/memory/reindex" });
    await service.start();
    await service.pause();

    for (const [method, url] of [
      ["GET", "/api/v1/memory/search?q=Tomatoes"],
      ["GET", "/api/v1/memory/status"],
      ["POST", "/api/v1/memory/reindex"],
    ] as const) {
      const response = await app.inject({ method, url });
      expect(response.statusCode).toBe(409);
      expect(response.json<ErrorBody>().error.code).toBe("integration_disabled");
    }
    await expect(service.reindex()).rejects.toMatchObject({ code: "vault_unavailable" });

    await service.start();
    const again = await app.inject({ method: "GET", url: "/api/v1/memory/search?q=Tomatoes" });
    expect(again.statusCode).toBe(200);
    await service.close();
  });
});
