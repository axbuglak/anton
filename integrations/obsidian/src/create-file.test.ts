import type { PathLike, StatOptions } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_COLLISION_ATTEMPTS } from "./create-file.js";
import { NODE_WRITE_OPS, type WriteOps } from "./create-file.js";
import { createLocalVaultFs } from "./local-vault-fs.js";
import { createGeneratedVault, type GeneratedVault } from "./testing/generated-vault.js";
import { VaultError, type VaultErrorCode } from "./vault-errors.js";
import type { VaultFs } from "./vault-fs.js";

// Generated vault in the OS temp directory only. Every scenario also proves that the pre-existing
// user files are byte-identical afterwards.

const USER_FILES: Record<string, string> = {
  "Inbox.md": "# Inbox\nuser note",
  "Notes/Plan.md": "plan",
  "Finance/taxes.md": "private",
  ".obsidian/app.json": "{}",
  ".trash/old.md": "old",
  "Anton2/sibling.md": "sibling",
};

async function treeHashes(root: string, dir = ""): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
    // Temp files of concurrent creates come and go while the tree is hashed.
    if (entry.name.endsWith(".tmp")) continue;
    const relative = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) Object.assign(out, await treeHashes(root, relative));
    else if (entry.isFile()) {
      try {
        out[relative] = createHash("sha256")
          .update(await readFile(join(root, relative)))
          .digest("hex");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  return out;
}

async function codeOf(promise: Promise<unknown>): Promise<VaultErrorCode> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof VaultError) return error.code;
    throw error;
  }
  throw new Error("Expected a VaultError");
}

let vault: GeneratedVault;
let baseline: Record<string, string>;

async function open(
  options: { writableFolders?: string[]; writeOps?: WriteOps; maxCreateBytes?: number } = {},
): Promise<VaultFs> {
  return createLocalVaultFs({
    rootPath: vault.root,
    excludedFolders: ["Finance"],
    writableFolders: options.writableFolders ?? ["Anton/Inbox"],
    ...(options.writeOps === undefined ? {} : { writeOps: options.writeOps }),
    ...(options.maxCreateBytes === undefined ? {} : { maxCreateBytes: options.maxCreateBytes }),
  });
}

function userFilesOnly(hashes: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(hashes).filter(([path]) => !path.startsWith("Anton/")));
}

beforeEach(async () => {
  vault = await createGeneratedVault();
  for (const [path, content] of Object.entries(USER_FILES)) await vault.write(path, content);
  baseline = await treeHashes(vault.root);
});

afterEach(async () => {
  // Every scenario: nothing the user owns changed.
  expect(userFilesOnly(await treeHashes(vault.root))).toEqual(userFilesOnly(baseline));
  await vault.cleanup();
});

async function antonFiles(): Promise<string[]> {
  try {
    return (await readdir(join(vault.root, "Anton/Inbox"))).sort();
  } catch {
    return [];
  }
}

describe("createFile: happy path", () => {
  it("creates the folder and the note with a private mode, and returns a relative path", async () => {
    const fs = await open();
    const created = await fs.createFile({
      folder: "Anton/Inbox",
      title: "Idea",
      content: "hello\n",
    });
    expect(created).toEqual({ path: "Anton/Inbox/Idea.md", suffixAdded: false, sizeBytes: 6 });
    const file = join(vault.root, "Anton/Inbox/Idea.md");
    expect(await readFile(file, "utf8")).toBe("hello\n");
    // The process umask decides the mode (ADR-0033): never wider than 0666, never executable.
    expect((await stat(file)).mode & 0o111).toBe(0);
    expect((await stat(file)).nlink).toBe(1);
    expect(await antonFiles()).toEqual(["Idea.md"]);
  });

  it("can read the created note back through the same vault", async () => {
    const fs = await open();
    const created = await fs.createFile({ folder: "Anton/Inbox", title: "Idea", content: "hello" });
    expect((await fs.readNote(created.path)).content).toBe("hello");
  });

  it("allows a sub folder of an allowed folder and creates missing levels", async () => {
    const fs = await open();
    const created = await fs.createFile({ folder: "Anton/Inbox/a/b", title: "Deep", content: "x" });
    expect(created.path).toBe("Anton/Inbox/a/b/Deep.md");
  });

  it("normalizes a decomposed folder spelling and a title to NFC", async () => {
    const fs = await open({ writableFolders: ["Anton/Café"] });
    const created = await fs.createFile({
      folder: "Anton/Cafe\u0301",
      title: "Cafe\u0301",
      content: "x",
    });
    expect(created.path).toBe("Anton/Caf\u00e9/Caf\u00e9.md");
  });
});

describe("createFile: collisions never overwrite", () => {
  it("adds a numeric suffix", async () => {
    const fs = await open();
    const first = await fs.createFile({ folder: "Anton/Inbox", title: "Same", content: "one" });
    const second = await fs.createFile({ folder: "Anton/Inbox", title: "Same", content: "two" });
    const third = await fs.createFile({ folder: "Anton/Inbox", title: "Same", content: "three" });
    expect([first.path, second.path, third.path]).toEqual([
      "Anton/Inbox/Same.md",
      "Anton/Inbox/Same 2.md",
      "Anton/Inbox/Same 3.md",
    ]);
    expect([first.suffixAdded, second.suffixAdded, third.suffixAdded]).toEqual([false, true, true]);
    expect(await readFile(join(vault.root, first.path), "utf8")).toBe("one");
  });

  it("treats a name that differs only by case or normalization as taken", async () => {
    const fs = await open();
    await fs.createFile({ folder: "Anton/Inbox", title: "Note", content: "one" });
    const lower = await fs.createFile({ folder: "Anton/Inbox", title: "note", content: "two" });
    expect(lower.path).toBe("Anton/Inbox/note 2.md");
    await fs.createFile({ folder: "Anton/Inbox", title: "Caf\u00e9", content: "a" });
    const nfd = await fs.createFile({ folder: "Anton/Inbox", title: "Cafe\u0301", content: "b" });
    expect(nfd.suffixAdded).toBe(true);
  });

  it("does not overwrite a file the user put into the folder", async () => {
    await vault.write("Anton/Inbox/Mine.md", "user text");
    const fs = await open();
    const created = await fs.createFile({ folder: "Anton/Inbox", title: "Mine", content: "model" });
    expect(created.path).toBe("Anton/Inbox/Mine 2.md");
    expect(await readFile(join(vault.root, "Anton/Inbox/Mine.md"), "utf8")).toBe("user text");
  });

  it("keeps an existing file byte-identical when it appears between the check and the publish", async () => {
    const ops: WriteOps = {
      ...NODE_WRITE_OPS,
      // The race: right before the first publish, someone creates the target name.
      link: async (existing, target) => {
        if (String(target).endsWith("Race.md")) {
          await writeFile(String(target), "winner");
        }
        return NODE_WRITE_OPS.link(existing, target);
      },
    };
    const fs = await open({ writeOps: ops });
    const created = await fs.createFile({ folder: "Anton/Inbox", title: "Race", content: "loser" });
    expect(created.path).toBe("Anton/Inbox/Race 2.md");
    expect(await readFile(join(vault.root, "Anton/Inbox/Race.md"), "utf8")).toBe("winner");
    expect(await readFile(join(vault.root, created.path), "utf8")).toBe("loser");
  });

  it("yields 25 distinct files from 25 concurrent creates of one title, none lost", async () => {
    const fs = await open();
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        fs.createFile({ folder: "Anton/Inbox", title: "Same", content: `body-${String(index)}` }),
      ),
    );
    expect(new Set(results.map((result) => result.path)).size).toBe(25);
    const files = await antonFiles();
    expect(files).toHaveLength(25);
    const bodies = await Promise.all(
      files.map((name) => readFile(join(vault.root, "Anton/Inbox", name), "utf8")),
    );
    expect(new Set(bodies).size).toBe(25);
  }, 60_000);

  it("gives up with a typed error after the attempt limit", async () => {
    const fs = await open();
    await mkdir(join(vault.root, "Anton/Inbox"), { recursive: true });
    await writeFile(join(vault.root, "Anton/Inbox/Full.md"), "1");
    for (let n = 2; n <= MAX_COLLISION_ATTEMPTS; n += 1) {
      await writeFile(join(vault.root, `Anton/Inbox/Full ${String(n)}.md`), "x");
    }
    expect(
      await codeOf(fs.createFile({ folder: "Anton/Inbox", title: "Full", content: "y" })),
    ).toBe("name_unavailable");
    expect((await antonFiles()).some((name) => name.endsWith(".tmp"))).toBe(false);
  });
});

describe("createFile: what may be written where", () => {
  it("refuses everything when no writable folder is configured", async () => {
    const fs = await open({ writableFolders: [] });
    expect(await codeOf(fs.createFile({ folder: "Anton", title: "x", content: "y" }))).toBe(
      "not_writable",
    );
    expect(await codeOf(fs.createFile({ folder: "Anton/Inbox", title: "x", content: "y" }))).toBe(
      "not_writable",
    );
  });

  it.each([
    ["Anton/../Notes", "invalid_path"],
    ["../outside", "invalid_path"],
    ["/etc", "invalid_path"],
    ["/Anton/Inbox", "invalid_path"],
    ["C:/Anton/Inbox", "invalid_path"],
    ["Anton\\Inbox", "invalid_path"],
    ["Anton/Inbox\0", "invalid_path"],
    ["Anton/%2e%2e/Notes", "invalid_path"],
    ["Anton/Inbox/%2f", "invalid_path"],
    ["", "invalid_path"],
    [".", "invalid_path"],
    ["Notes", "not_writable"],
    ["Anton", "not_writable"],
    ["Anton2/Inbox", "not_writable"],
    ["anton/Inbox", "not_writable"],
    ["ANTON/Inbox", "not_writable"],
    ["Anton/inbox", "not_writable"],
    ["Anton/Other", "not_writable"],
    ["Anton/.obsidian", "not_writable"],
    ["Anton/Inbox/.trash", "not_writable"],
    ["Anton/Inbox/.hidden", "not_writable"],
    ["Anton/Inbox/trailing.", "not_writable"],
    ["Anton/Inbox/CON", "not_writable"],
    ["Finance", "not_writable"],
    [".obsidian", "not_writable"],
  ] as const)("rejects the folder %j with %s", async (folder, code) => {
    const fs = await open({ writableFolders: ["Anton/Inbox"] });
    expect(await codeOf(fs.createFile({ folder, title: "x", content: "y" }))).toBe(code);
    expect(await antonFiles()).toEqual([]);
  });

  it("never writes into a lowercase anton folder, whatever the filesystem's case rules", async () => {
    await vault.write("anton/Inbox/lower.md", "user lower");
    baseline = await treeHashes(vault.root);
    const fs = await open();
    const before = baseline;
    let outcome: string;
    try {
      await fs.createFile({ folder: "Anton/Inbox", title: "x", content: "y" });
      outcome = "created";
    } catch (error) {
      outcome = error instanceof VaultError ? error.code : "other";
    }
    const after = await treeHashes(vault.root);
    const lowerKeys = Object.keys(after).filter(
      (path) => path.toLowerCase() === "anton/inbox/lower.md",
    );
    expect(lowerKeys).toHaveLength(1);
    expect(after[lowerKeys[0] ?? ""]).toBe(before[lowerKeys[0] ?? ""]);
    // Case-insensitive disk: the existing `anton` is not `Anton`, so refused. Case-sensitive disk:
    // a separate real `Anton` folder is created next to it.
    expect(["not_writable", "created"]).toContain(outcome);
    if (outcome === "created") {
      expect(
        (await readdir(vault.root)).filter((name) => name.toLowerCase() === "anton"),
      ).toHaveLength(2);
    }
  });

  it("rejects bad allowlist entries at startup", async () => {
    for (const entry of ["Notes", "anton", "Anton/.obsidian", "../Anton", "/Anton", "", "Anton2"]) {
      expect(await codeOf(open({ writableFolders: [entry] }))).toBe("invalid_path");
    }
  });

  it("builds a safe file name from a hostile title and keeps it in the folder", async () => {
    const fs = await open();
    const created = await fs.createFile({
      folder: "Anton/Inbox",
      title: "../../Notes/Plan",
      content: "evil",
    });
    expect(created.path.startsWith("Anton/Inbox/")).toBe(true);
    expect(created.path.slice("Anton/Inbox/".length)).not.toContain("/");
    expect(await readFile(join(vault.root, "Notes/Plan.md"), "utf8")).toBe("plan");
  });

  it("rejects a body over the size cap before touching the disk", async () => {
    const fs = await open({ maxCreateBytes: 10 });
    expect(
      await codeOf(fs.createFile({ folder: "Anton/Inbox", title: "x", content: "é".repeat(6) })),
    ).toBe("too_large");
    expect(await antonFiles()).toEqual([]);
    expect(
      (await fs.createFile({ folder: "Anton/Inbox", title: "x", content: "é".repeat(5) }))
        .sizeBytes,
    ).toBe(10);
  });

  it("rejects too deep folders and over-long paths", async () => {
    const fs = await open({ writableFolders: ["Anton"] });
    expect(await codeOf(fs.createFile({ folder: "Anton/a/b/c", title: "x", content: "y" }))).toBe(
      "not_writable",
    );
    const long = "x".repeat(100);
    const deep = `Anton/${long}/${long}/${long}/${long}`;
    const deepFs = await open({ writableFolders: [deep] });
    expect(await codeOf(deepFs.createFile({ folder: deep, title: long, content: "y" }))).toBe(
      "invalid_path",
    );
  });

  it("keeps the file name within 255 bytes for any title", async () => {
    const fs = await open();
    const created = await fs.createFile({
      folder: "Anton/Inbox",
      title: "日".repeat(300),
      content: "y",
    });
    const name = created.path.split("/").at(-1) ?? "";
    expect(Buffer.byteLength(name, "utf8")).toBeLessThanOrEqual(255);
  });
});

describe("createFile: links and special files", () => {
  it("refuses a symlinked Anton folder pointing outside the vault", async () => {
    await symlink(vault.outsideDir, join(vault.root, "Anton"));
    const fs = await open();
    expect(await codeOf(fs.createFile({ folder: "Anton/Inbox", title: "x", content: "y" }))).toBe(
      "not_writable",
    );
    expect(await readdir(vault.outsideDir)).toEqual(["secret.md"]);
  });

  it("refuses a symlinked Anton folder pointing to a user folder", async () => {
    await symlink(join(vault.root, "Notes"), join(vault.root, "Anton"));
    const fs = await open();
    expect(await codeOf(fs.createFile({ folder: "Anton/Inbox", title: "x", content: "y" }))).toBe(
      "not_writable",
    );
    expect(await readdir(join(vault.root, "Notes"))).toEqual(["Plan.md"]);
  });

  it("refuses a symlinked sub folder pointing outside or to a user folder", async () => {
    await mkdir(join(vault.root, "Anton"));
    await symlink(vault.outsideDir, join(vault.root, "Anton/Inbox"));
    const fs = await open();
    expect(await codeOf(fs.createFile({ folder: "Anton/Inbox", title: "x", content: "y" }))).toBe(
      "not_writable",
    );
    expect(await readdir(vault.outsideDir)).toEqual(["secret.md"]);
  });

  it("refuses a symlinked sub folder inside the allowed folder", async () => {
    await mkdir(join(vault.root, "Anton/Inbox"), { recursive: true });
    await mkdir(join(vault.root, "Anton/Elsewhere"));
    await symlink(join(vault.root, "Anton/Elsewhere"), join(vault.root, "Anton/Inbox/linked"));
    const fs = await open();
    expect(
      await codeOf(fs.createFile({ folder: "Anton/Inbox/linked", title: "x", content: "y" })),
    ).toBe("not_writable");
    expect(await readdir(join(vault.root, "Anton/Elsewhere"))).toEqual([]);
  });

  it("does not follow a symlink at the target name, and does not touch what it points to", async () => {
    await mkdir(join(vault.root, "Anton/Inbox"), { recursive: true });
    await symlink(vault.outsideSecret, join(vault.root, "Anton/Inbox/Linked.md"));
    const fs = await open();
    const created = await fs.createFile({ folder: "Anton/Inbox", title: "Linked", content: "new" });
    expect(created.path).toBe("Anton/Inbox/Linked 2.md");
    expect(await readFile(vault.outsideSecret, "utf8")).toBe("SECRET-OUTSIDE-THE-VAULT");
  });

  it("does not follow a dangling symlink at the target name", async () => {
    await mkdir(join(vault.root, "Anton/Inbox"), { recursive: true });
    await symlink(
      join(vault.outsideDir, "new-file.md"),
      join(vault.root, "Anton/Inbox/Dangling.md"),
    );
    const fs = await open();
    const created = await fs.createFile({
      folder: "Anton/Inbox",
      title: "Dangling",
      content: "new",
    });
    expect(created.suffixAdded).toBe(true);
    expect(await readdir(vault.outsideDir)).toEqual(["secret.md"]);
  });

  it("treats a hardlink and a directory at the target name as taken and leaves them alone", async () => {
    await mkdir(join(vault.root, "Anton/Inbox/Dir.md"), { recursive: true });
    await link(join(vault.root, "Inbox.md"), join(vault.root, "Anton/Inbox/Hard.md"));
    const fs = await open();
    expect((await fs.createFile({ folder: "Anton/Inbox", title: "Dir", content: "a" })).path).toBe(
      "Anton/Inbox/Dir 2.md",
    );
    expect((await fs.createFile({ folder: "Anton/Inbox", title: "Hard", content: "b" })).path).toBe(
      "Anton/Inbox/Hard 2.md",
    );
    expect(await readFile(join(vault.root, "Inbox.md"), "utf8")).toBe("# Inbox\nuser note");
    expect((await stat(join(vault.root, "Anton/Inbox/Dir.md"))).isDirectory()).toBe(true);
  });

  it("treats a FIFO at the target name as taken without opening it", async () => {
    await mkdir(join(vault.root, "Anton/Inbox"), { recursive: true });
    execFileSync("mkfifo", [join(vault.root, "Anton/Inbox/Pipe.md")]);
    const fs = await open();
    const created = await fs.createFile({ folder: "Anton/Inbox", title: "Pipe", content: "x" });
    expect(created.path).toBe("Anton/Inbox/Pipe 2.md");
  });

  it("removes its own link when the folder is swapped for a symlink before the publish check", async () => {
    await mkdir(join(vault.root, "Anton/Inbox"), { recursive: true });
    let swapped = false;
    const ops: WriteOps = {
      ...NODE_WRITE_OPS,
      // After the temp file is written, a sync client replaces the folder with a link.
      link: async (existing, target) => {
        await NODE_WRITE_OPS.link(existing, target);
        if (!swapped) {
          swapped = true;
          await rename(join(vault.root, "Anton/Inbox"), join(vault.root, "Anton/Moved"));
          await symlink(join(vault.root, "Anton/Moved"), join(vault.root, "Anton/Inbox"));
        }
      },
    };
    const fs = await open({ writeOps: ops });
    expect(
      await codeOf(fs.createFile({ folder: "Anton/Inbox", title: "Swap", content: "x" })),
    ).toBe("not_writable");
    const moved = await readdir(join(vault.root, "Anton/Moved"));
    expect(moved.filter((name) => name.endsWith(".md"))).toEqual([]);
  });
});

describe("createFile: a failure at any step leaves no partial note", () => {
  const STEPS = ["mkdir", "open", "link", "unlink", "lstat", "realpath", "readdir"] as const;

  it.each(STEPS)("failing %s publishes nothing at a final name", async (step) => {
    let calls = 0;
    const ops: WriteOps = {
      ...NODE_WRITE_OPS,
      [step]: (...args: unknown[]) => {
        calls += 1;
        // Fail the first call of this step, with a path-bearing OS error.
        if (calls === 1) {
          return Promise.reject(
            Object.assign(new Error(`EIO: boom ${String(args[0])}`), { code: "EIO" }),
          );
        }
        return (NODE_WRITE_OPS[step] as (...inner: unknown[]) => Promise<unknown>)(...args);
      },
    };
    const fs = await open({ writeOps: ops });
    let thrown: unknown;
    try {
      await fs.createFile({ folder: "Anton/Inbox", title: "Crash", content: "text" });
    } catch (error) {
      thrown = error;
    }
    if (thrown !== undefined) {
      expect(thrown).toBeInstanceOf(VaultError);
      // A fixed message: no path and no OS text.
      expect((thrown as VaultError).message).not.toContain(vault.root);
      expect((thrown as VaultError).message).not.toContain("boom");
    }
    const names = await antonFiles();
    expect(names.filter((name) => name.endsWith(".md") && name !== "Crash.md")).toEqual([]);
    // Whatever is at the final name is complete.
    if (names.includes("Crash.md")) {
      expect(await readFile(join(vault.root, "Anton/Inbox/Crash.md"), "utf8")).toBe("text");
    }
    // No stray temp file survives a failed create. Only when the cleanup itself is what fails can
    // a temp remain: it is hidden, ends in .tmp (ignored by the watcher) and is not a note.
    if (step !== "unlink") {
      expect(names.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    }
  });

  it("a failed write of the temp content leaves nothing, not even a temp file", async () => {
    const ops: WriteOps = {
      ...NODE_WRITE_OPS,
      open: async (path, flags, mode) => {
        const handle = await NODE_WRITE_OPS.open(path, flags, mode);
        if (String(path).endsWith(".tmp")) {
          handle.writeFile = () =>
            Promise.reject(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));
        }
        return handle;
      },
    };
    const fs = await open({ writeOps: ops });
    expect(
      await codeOf(fs.createFile({ folder: "Anton/Inbox", title: "Full", content: "text" })),
    ).toBe("io_error");
    expect(await antonFiles()).toEqual([]);
  });

  it("a failed fsync leaves nothing at the final name", async () => {
    const ops: WriteOps = {
      ...NODE_WRITE_OPS,
      open: async (path, flags, mode) => {
        const handle = await NODE_WRITE_OPS.open(path, flags, mode);
        if (String(path).endsWith(".tmp")) {
          handle.sync = () => Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" }));
        }
        return handle;
      },
    };
    const fs = await open({ writeOps: ops });
    expect(
      await codeOf(fs.createFile({ folder: "Anton/Inbox", title: "Sync", content: "text" })),
    ).toBe("io_error");
    expect(await antonFiles()).toEqual([]);
  });

  it("uses a temp name the watcher ignores", async () => {
    const seen: string[] = [];
    const ops: WriteOps = {
      ...NODE_WRITE_OPS,
      link: (existing, target) => {
        seen.push(String(existing));
        return NODE_WRITE_OPS.link(existing, target);
      },
    };
    const fs = await open({ writeOps: ops });
    await fs.createFile({ folder: "Anton/Inbox", title: "T", content: "x" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/\.tmp$/);
  });
});

describe("createFile: only its own link is ever removed", () => {
  it("leaves a different file that appeared at the final name byte-identical and fails closed", async () => {
    await mkdir(join(vault.root, "Anton/Inbox"), { recursive: true });
    let lstatCalls = 0;
    const ops: WriteOps = {
      ...NODE_WRITE_OPS,
      lstat: (async (path: PathLike, options?: StatOptions) => {
        // The confirm step's lstat of the final name: a sync client swapped in another file.
        if (String(path).endsWith("Mine.md") && (lstatCalls += 1) === 1) {
          await NODE_WRITE_OPS.unlink(String(path));
          await writeFile(String(path), "someone else's file");
        }
        return NODE_WRITE_OPS.lstat(path, options as StatOptions & { bigint?: false });
      }) as WriteOps["lstat"],
    };
    const fs = await open({ writeOps: ops });
    expect(
      await codeOf(fs.createFile({ folder: "Anton/Inbox", title: "Mine", content: "x" })),
    ).toBe("io_error");
    expect(await readFile(join(vault.root, "Anton/Inbox/Mine.md"), "utf8")).toBe(
      "someone else's file",
    );
    expect((await antonFiles()).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("deletes nothing outside Anton when the folder is swapped for a symlink", async () => {
    await mkdir(join(vault.root, "Anton/Inbox"), { recursive: true });
    await writeFile(join(vault.outsideDir, "keep.md"), "outside user file");
    let swapped = false;
    const ops: WriteOps = {
      ...NODE_WRITE_OPS,
      link: async (existing, target) => {
        await NODE_WRITE_OPS.link(existing, target);
        if (!swapped) {
          swapped = true;
          await rename(join(vault.root, "Anton/Inbox"), join(vault.root, "Anton/Moved"));
          await symlink(vault.outsideDir, join(vault.root, "Anton/Inbox"));
          await writeFile(join(vault.outsideDir, "Swap.md"), "outside file with our name");
        }
      },
    };
    const fs = await open({ writeOps: ops });
    expect(
      await codeOf(fs.createFile({ folder: "Anton/Inbox", title: "Swap", content: "x" })),
    ).toBe("not_writable");
    expect(await readFile(join(vault.outsideDir, "keep.md"), "utf8")).toBe("outside user file");
    expect(await readFile(join(vault.outsideDir, "secret.md"), "utf8")).toBe(
      "SECRET-OUTSIDE-THE-VAULT",
    );
    expect(await readFile(join(vault.outsideDir, "Swap.md"), "utf8")).toBe(
      "outside file with our name",
    );
  });

  it("still removes its own link on the normal failure path", async () => {
    await mkdir(join(vault.root, "Anton/Inbox"), { recursive: true });
    const ops: WriteOps = {
      ...NODE_WRITE_OPS,
      realpath: (async (path: PathLike) => {
        // The post-publish folder check fails (the first realpath is the pre-publish one).
        if (String(path).endsWith("Inbox") && published) throw new Error("boom");
        return NODE_WRITE_OPS.realpath(path);
      }) as WriteOps["realpath"],
      link: async (existing, target) => {
        await NODE_WRITE_OPS.link(existing, target);
        published = true;
      },
    };
    let published = false;
    const fs = await open({ writeOps: ops });
    expect(await codeOf(fs.createFile({ folder: "Anton/Inbox", title: "Own", content: "x" }))).toBe(
      "io_error",
    );
    expect(await antonFiles()).toEqual([]);
  });
});

describe("createFile: limits on new folders and housekeeping", () => {
  it("creates at most two new levels below an allowlisted folder", async () => {
    const fs = await open();
    expect(
      (await fs.createFile({ folder: "Anton/Inbox/a/b", title: "x", content: "y" })).path,
    ).toBe("Anton/Inbox/a/b/x.md");
    expect(
      await codeOf(fs.createFile({ folder: "Anton/Inbox/a/b/c", title: "x", content: "y" })),
    ).toBe("not_writable");
  });

  it("removes only stale temp files of its own name", async () => {
    const dir = join(vault.root, "Anton/Inbox");
    await mkdir(dir, { recursive: true });
    const oldTime = new Date(Date.now() - 2 * 3_600_000);
    const lonely = join(dir, ".anton-create-aaaaaaaaaaaaaaaaaaaaaaaa.tmp");
    const fresh = join(dir, ".anton-create-bbbbbbbbbbbbbbbbbbbbbbbb.tmp");
    const other = join(dir, "user-file.tmp");
    const linkedTmp = join(dir, ".anton-create-cccccccccccccccccccccccc.tmp");
    await writeFile(lonely, "x");
    await writeFile(fresh, "x");
    await writeFile(other, "x");
    await writeFile(join(dir, "Kept.md"), "note");
    await link(join(dir, "Kept.md"), linkedTmp);
    for (const path of [lonely, other, linkedTmp]) await utimes(path, oldTime, oldTime);
    baseline = await treeHashes(vault.root);
    const fs = await open();
    await fs.createFile({ folder: "Anton/Inbox", title: "New", content: "y" });
    const names = await readdir(dir);
    expect(names).not.toContain(".anton-create-aaaaaaaaaaaaaaaaaaaaaaaa.tmp");
    expect(names).not.toContain(".anton-create-cccccccccccccccccccccccc.tmp");
    expect(names).toContain(".anton-create-bbbbbbbbbbbbbbbbbbbbbbbb.tmp");
    expect(names).toContain("user-file.tmp");
    expect(await readFile(join(dir, "Kept.md"), "utf8")).toBe("note");
  });
});
