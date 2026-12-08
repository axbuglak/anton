import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFsChangeSource } from "./fs-change-source.js";
import type {
  FsVaultChangeSource,
  VaultChangeEvents,
  VaultWatchErrorCode,
} from "./fs-change-source.js";
import { createGeneratedVault } from "./testing/generated-vault.js";
import type { GeneratedVault } from "./testing/generated-vault.js";

// Real filesystem, temp vault. Assertions poll with a generous timeout: fs.watch delivery time
// varies by platform and load, so there are no fixed sleeps. Negative checks use a marker note
// written afterwards: once the marker arrives, earlier events of the same burst have arrived.
// Verified on macOS (FSEvents). Linux (inotify, recursive since Node 20) is unverified here.

// Longer than RESCAN_QUIET_MS in fs-change-source.ts.
const QUIET_WINDOW_WAIT_MS = 1100;
const POLL = { timeout: 8000, interval: 25 };

let vault: GeneratedVault;
let source: FsVaultChangeSource | undefined;
let changed: string[];
let rescans: number;
let failures: VaultWatchErrorCode[];

const listener = (): VaultChangeEvents => ({
  onNoteChanged: (path) => changed.push(path),
  onRescanNeeded: () => {
    rescans += 1;
  },
  onFailure: (code) => failures.push(code),
});

beforeEach(async () => {
  vault = await createGeneratedVault();
  changed = [];
  rescans = 0;
  failures = [];
  await vault.write("seed.md", "seed");
});

afterEach(async () => {
  await source?.close();
  source = undefined;
  await vault.cleanup();
});

async function begin(excluded: string[] = []): Promise<void> {
  source = createFsChangeSource({ rootPath: vault.root, excludedFolders: excluded });
  await source.start(listener());
  // fs.watch may need a moment before it reports; a probe write proves it is live.
  await vi.waitFor(async () => {
    await writeFile(join(vault.root, "probe.md"), String(Math.random()));
    expect(changed).toContain("probe.md");
  }, POLL);
  changed.length = 0;
  // Setup done before the watcher started (the vault folder, seed.md) can still report a late
  // event that asks for a scan. Events of one burst arrive in order, so after the probe they are in.
  rescans = 0;
}

// The probe and marker notes may report late or twice: they are ours, not a finding.
const unexpected = (): string[] =>
  changed.filter((path) => path !== "probe.md" && !path.startsWith("marker-"));

async function marker(): Promise<void> {
  const name = `marker-${String(Math.random()).slice(2)}.md`;
  await vi.waitFor(async () => {
    await writeFile(join(vault.root, name), String(Math.random()));
    expect(changed).toContain(name);
  }, POLL);
}

describe("createFsChangeSource on a real vault", () => {
  it("reports create, edit, rename and delete of notes, including nested folders", async () => {
    await begin();

    await vault.write("Deep/Er/new.md", "x");
    await vi.waitFor(() => {
      expect(changed).toContain("Deep/Er/new.md");
    }, POLL);
    changed.length = 0;
    await writeFile(join(vault.root, "Deep/Er/new.md"), "edited");
    await vi.waitFor(() => {
      expect(changed).toContain("Deep/Er/new.md");
    }, POLL);
    changed.length = 0;
    await rename(join(vault.root, "Deep/Er/new.md"), join(vault.root, "moved.md"));
    await vi.waitFor(() => {
      expect(changed).toContain("Deep/Er/new.md");
      expect(changed).toContain("moved.md");
    }, POLL);
    changed.length = 0;
    await unlink(join(vault.root, "moved.md"));
    await vi.waitFor(() => {
      expect(changed).toContain("moved.md");
    }, POLL);
    expect(failures).toEqual([]);
  });

  it("sees an atomic save (temp file, then rename over the note) as a change of the note only", async () => {
    await begin();

    await writeFile(join(vault.root, "seed.md.tmp"), "new text");
    await rename(join(vault.root, "seed.md.tmp"), join(vault.root, "seed.md"));

    await vi.waitFor(() => {
      expect(changed).toContain("seed.md");
    }, POLL);
    expect(changed.some((path) => path.endsWith(".tmp"))).toBe(false);
  });

  it("ignores temp, sync, placeholder and non-note files", async () => {
    await begin();

    for (const name of [
      ".DS_Store",
      ".Note.md.icloud",
      "a.md~",
      "b.tmp",
      "c.sync-conflict-20260101-120000-ABCDEFG.md",
      "d (conflicted copy).md",
      "image.png",
      ".#lock.md",
    ]) {
      await writeFile(join(vault.root, name), "x");
    }
    await marker();

    expect(unexpected()).toEqual([]);
  });

  it("applies the vault policy: .obsidian, .trash and configured folders are never reported", async () => {
    await mkdir(join(vault.root, ".obsidian"));
    await mkdir(join(vault.root, ".trash"));
    await mkdir(join(vault.root, "Private"));
    await begin(["Private"]);

    await writeFile(join(vault.root, ".obsidian/workspace.md"), "x");
    await writeFile(join(vault.root, ".trash/old.md"), "x");
    await writeFile(join(vault.root, "Private/diary.md"), "x");
    await marker();

    expect(unexpected()).toEqual([]);
  });

  it("asks for a scan when a folder is moved (its notes get no events of their own)", async () => {
    await begin();
    // Rewritten until reported: the first event of a new folder can arrive late or be dropped.
    await vi.waitFor(async () => {
      await vault.write("Old/inner.md", String(Math.random()));
      expect(changed).toContain("Old/inner.md");
    }, POLL);
    // Let the burst of the folder creation end before counting scans for the move.
    await marker();
    // Non-note events within the source's quiet window after a scan request are ignored by
    // design, so the move must come after it.
    await new Promise((resolve) => setTimeout(resolve, QUIET_WINDOW_WAIT_MS));
    rescans = 0;

    await rename(join(vault.root, "Old"), join(vault.root, "New"));

    await vi.waitFor(() => {
      expect(rescans).toBeGreaterThan(0);
    }, POLL);
  });

  it("stops reporting after close", async () => {
    await begin();
    await source?.close();
    changed.length = 0;
    // A second, live source is the barrier: once it has seen the write, the closed one would have too.
    const seen: string[] = [];
    const barrier = createFsChangeSource({ rootPath: vault.root });
    await barrier.start({
      onNoteChanged: (path) => seen.push(path),
      onRescanNeeded: () => undefined,
      onFailure: () => undefined,
    });
    try {
      await vi.waitFor(async () => {
        await writeFile(join(vault.root, "after.md"), String(Math.random()));
        expect(seen).toContain("after.md");
      }, POLL);
    } finally {
      await barrier.close();
    }

    expect(changed).toEqual([]);
  });

  it("asks for a scan, never a note index, when a folder is named like a note", async () => {
    // begin() first: a folder made before the watcher starts can report late, after it was
    // renamed, and a vanished `*.md` path is then correctly treated as a deleted note.
    await begin();
    await mkdir(join(vault.root, "dir.md"));
    await vi.waitFor(() => {
      expect(rescans).toBeGreaterThan(0);
    }, POLL);
    await new Promise((resolve) => setTimeout(resolve, QUIET_WINDOW_WAIT_MS));
    changed.length = 0;
    rescans = 0;

    await rename(join(vault.root, "dir.md"), join(vault.root, "dir2.md"));

    await vi.waitFor(() => {
      expect(rescans).toBeGreaterThan(0);
    }, POLL);
    await marker();
    // dir2.md exists as a directory and never vanished, so it is never a note change.
    expect(changed).not.toContain("dir2.md");
  });

  it("does not ask for a scan for a vanished temp or editor file", async () => {
    await begin();

    for (const name of ["4913", "x.swp", ".sb-abc-def", ".~lock.a.md#"]) {
      await writeFile(join(vault.root, name), "x");
      await unlink(join(vault.root, name));
    }
    await marker();

    expect(rescans).toBe(0);
  });

  it("reports a missing vault as a start failure with a fixed code", async () => {
    source = createFsChangeSource({ rootPath: join(vault.root, "does-not-exist") });

    await expect(source.start(listener())).rejects.toMatchObject({ code: "watch_failed" });
  });
});
