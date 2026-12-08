import { spawnSync } from "node:child_process";
import { chmod, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCapped } from "./read-capped.js";
import { createLocalVaultFs } from "./local-vault-fs.js";
import { VaultError, type VaultErrorCode } from "./vault-errors.js";
import type { VaultFs } from "./vault-fs.js";
import { createVaultPolicy, parseRelativePath } from "./vault-policy.js";
import { createGeneratedVault, type GeneratedVault } from "./testing/generated-vault.js";

async function codeOf(promise: Promise<unknown>): Promise<VaultErrorCode> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof VaultError) {
      return error.code;
    }
    throw error;
  }
  throw new Error("Expected a VaultError");
}

describe("vault path attacks", () => {
  let vault: GeneratedVault;
  let fs: VaultFs;

  beforeEach(async () => {
    vault = await createGeneratedVault();
    await vault.write("Notes/ok.md", "fine");
    await vault.write(".obsidian/workspace.md", "config");
    await vault.write(".trash/deleted.md", "trash");
    await vault.write("Finance/taxes.md", "private");
    await vault.write("Notes/Fin/inner.md", "kept");
    await vault.write("Café/menu.md", "unicode folder");
    fs = await createLocalVaultFs({
      rootPath: vault.root,
      excludedFolders: ["Finance", "Notes/Fin"],
    });
  });

  afterEach(async () => {
    await vault.cleanup();
  });

  it.each([
    ["dot-dot at the start", "../outside/secret.md"],
    ["dot-dot in the middle", "Notes/../../outside/secret.md"],
    ["dot-dot that stays inside", "Notes/../Notes/ok.md"],
    ["a bare dot-dot", ".."],
    ["encoded dot-dot", "%2e%2e/outside/secret.md"],
    ["encoded slash", "Notes%2f..%2f..%2foutside/secret.md"],
    ["encoded backslash", "Notes%5cok.md"],
    ["encoded NUL", "Notes/ok.md%00.png"],
    ["backslash traversal", "..\\outside\\secret.md"],
    ["an absolute path", "/etc/passwd"],
    ["the absolute path of the secret", "/tmp/secret.md"],
    ["a Windows drive path", "C:/Windows/win.ini"],
    ["a NUL byte", "Notes/ok.md\0.png"],
    ["an empty path", ""],
    ["only dots and slashes", "./"],
  ])("rejects %s", async (_name, path) => {
    expect(await codeOf(fs.readNote(path))).toBe("invalid_path");
  });

  it("treats double-encoded traversal as a literal name that does not exist", async () => {
    expect(await codeOf(fs.readNote("%252e%252e/x.md"))).toBe("not_found");
  });

  it("rejects an absolute path to the real outside file", async () => {
    expect(await codeOf(fs.readNote(vault.outsideSecret))).toBe("invalid_path");
  });

  it("never returns outside content for any traversal spelling", async () => {
    for (const path of ["../outside/secret.md", `${"../".repeat(8)}${vault.outsideSecret}`]) {
      expect(await codeOf(fs.readNote(path))).toBe("invalid_path");
    }
  });

  describe("symlinks", () => {
    it("rejects a file symlink that points outside the vault", async () => {
      await vault.link("Notes/escape.md", vault.outsideSecret);
      expect(await codeOf(fs.readNote("Notes/escape.md"))).toBe("path_escapes_vault");
      expect(await codeOf(fs.statNote("Notes/escape.md"))).toBe("path_escapes_vault");
    });

    it("rejects a folder symlink that points outside the vault", async () => {
      await vault.link("Linked", vault.outsideDir);
      expect(await codeOf(fs.readNote("Linked/secret.md"))).toBe("path_escapes_vault");
    });

    it("rejects a chain of links that ends outside the vault", async () => {
      await vault.link("hop2", vault.outsideDir);
      await vault.link("hop1", "hop2");
      expect(await codeOf(fs.readNote("hop1/secret.md"))).toBe("path_escapes_vault");
    });

    it("allows a symlink that stays inside the vault", async () => {
      await vault.link("Notes/alias.md", "ok.md");
      expect((await fs.readNote("Notes/alias.md")).content).toBe("fine");
    });

    it("does not list notes reached through an escaping link", async () => {
      await vault.link("Linked", vault.outsideDir);
      await vault.link("Notes/escape.md", vault.outsideSecret);
      const paths = (await fs.listNotes()).map((note) => note.path);
      expect(paths.some((path) => path.includes("escape") || path.startsWith("Linked"))).toBe(
        false,
      );
    });

    it("does not hang on a link loop", async () => {
      await vault.link("Notes/loop", vault.root);
      const paths = (await fs.listNotes()).map((note) => note.path);
      expect(paths).toContain("Notes/ok.md");
    });

    it("rejects an excluded folder reached through a link inside the vault", async () => {
      await vault.link("Innocent", "Finance");
      expect(await codeOf(fs.readNote("Innocent/taxes.md"))).toBe("not_readable");
      const paths = (await fs.listNotes()).map((note) => note.path);
      expect(paths.some((path) => path.startsWith("Innocent"))).toBe(false);
    });
  });

  describe("excluded folders", () => {
    it.each([
      [".obsidian/workspace.md"],
      [".trash/deleted.md"],
      ["Finance/taxes.md"],
      ["Notes/Fin/inner.md"],
    ])("rejects %s", async (path) => {
      expect(await codeOf(fs.readNote(path))).toBe("not_readable");
    });

    it.each([
      ["different case", "finance/taxes.md"],
      ["upper case", "FINANCE/taxes.md"],
      ["a dot segment", "./Finance/taxes.md"],
      ["a doubled slash", "Finance//taxes.md"],
      ["a detour that is not a traversal", "Finance/./taxes.md"],
      ["a nested excluded path in other case", "notes/FIN/inner.md"],
      ["the config folder in other case", ".OBSIDIAN/workspace.md"],
      ["the trash in other case", ".Trash/deleted.md"],
    ])("rejects an excluded folder reached by %s", async (_name, path) => {
      expect(["not_readable", "not_found"]).toContain(await codeOf(fs.readNote(path)));
      expect(await codeOf(fs.readNote(path))).not.toBe("too_large");
    });

    it("never lists excluded folders", async () => {
      const paths = (await fs.listNotes()).map((note) => note.path);
      expect(paths).toEqual(["Café/menu.md", "Notes/ok.md"]);
    });

    it("reports a policy denial before it reveals whether the file exists", async () => {
      expect(await codeOf(fs.readNote("Finance/does-not-exist.md"))).toBe("not_readable");
    });
  });

  describe("Unicode normalization", () => {
    const nfd = "Cafe\u0301/menu.md";
    const nfc = "Caf\u00e9/menu.md";

    it("reads a folder by either normalization form, as the filesystem allows", async () => {
      expect(nfd).not.toBe(nfc);
      expect((await fs.readNote(nfc)).content).toBe("unicode folder");
      // Probe: does this filesystem treat NFC and NFD names as one? (APFS does, ext4 does not.)
      const sameOnDisk = await fs.readNote(nfd).then(
        () => true,
        () => false,
      );
      if (sameOnDisk) {
        expect((await fs.readNote(nfd)).content).toBe("unicode folder");
      } else {
        expect(await codeOf(fs.readNote(nfd))).toBe("not_found");
      }
    });

    it("excludes a folder under every normalization form", async () => {
      await vault.write("Privé/diary.md", "secret");
      const excluding = await createLocalVaultFs({
        rootPath: vault.root,
        excludedFolders: ["Prive\u0301"],
      });
      expect(await codeOf(excluding.readNote("Priv\u00e9/diary.md"))).toBe("not_readable");
      expect(await codeOf(excluding.readNote("Prive\u0301/diary.md"))).toBe("not_readable");
      expect((await excluding.listNotes()).some((note) => note.path.startsWith("Priv"))).toBe(
        false,
      );
    });

    it("reports note paths in NFC", async () => {
      const paths = (await fs.listNotes()).map((note) => note.path);
      expect(paths.every((path) => path === path.normalize("NFC"))).toBe(true);
    });
  });

  describe("names that merely start with dots", () => {
    it("reads, lists and follows an in-vault link named like ..archive", async () => {
      await vault.write("..archive/x.md", "dotted");
      await vault.link("Notes/..alias.md", "ok.md");
      expect((await fs.readNote("..archive/x.md")).content).toBe("dotted");
      expect((await fs.readNote("Notes/..alias.md")).content).toBe("fine");
      const paths = (await fs.listNotes()).map((note) => note.path);
      expect(paths).toContain("..archive/x.md");
      expect(paths).toContain("Notes/..alias.md");
    });
  });

  describe("listing", () => {
    it("lists a folder under its real path even when a link sorts before it", async () => {
      await vault.write("Zeta/z.md", "z");
      await vault.link("Alpha", "Zeta");
      const paths = (await fs.listNotes()).map((note) => note.path);
      expect(paths).toContain("Zeta/z.md");
    });

    it("fails with too_deep instead of silently truncating", async () => {
      const shallow = await createLocalVaultFs({ rootPath: vault.root, maxDirectoryDepth: 2 });
      await vault.write("a/b/c/d/deep.md", "x");
      expect(await codeOf(shallow.listNotes())).toBe("too_deep");
    });

    it("lists a folder exactly at the depth limit", async () => {
      const limited = await createLocalVaultFs({ rootPath: vault.root, maxDirectoryDepth: 4 });
      await vault.write("a/b/c/d/ok.md", "x");
      expect((await limited.listNotes()).map((n) => n.path)).toContain("a/b/c/d/ok.md");
    });

    it("fails with too_many_notes at the injected limit", async () => {
      const tiny = await createLocalVaultFs({ rootPath: vault.root, maxListedNotes: 1 });
      expect(await codeOf(tiny.listNotes())).toBe("too_many_notes");
    });

    it.skipIf(process.getuid?.() === 0)(
      "skips an unreadable subfolder and lists the rest",
      async () => {
        await vault.write("Locked/hidden.md", "x");
        await chmod(join(vault.root, "Locked"), 0o000);
        try {
          const paths = (await fs.listNotes()).map((note) => note.path);
          expect(paths).toContain("Notes/ok.md");
          expect(paths.some((path) => path.startsWith("Locked"))).toBe(false);
        } finally {
          await chmod(join(vault.root, "Locked"), 0o755);
        }
      },
    );
  });

  describe("reading a file that changes after the check", () => {
    it("rejects a file that grew past the cap after the stat", async () => {
      await vault.write("Notes/grow.md", "x".repeat(10));
      const identity = await stat(join(vault.root, "Notes/grow.md"));
      await writeFile(join(vault.root, "Notes/grow.md"), "x".repeat(50));
      await expect(
        readCapped(join(vault.root, "Notes/grow.md"), 20, { ino: identity.ino, dev: identity.dev }),
      ).rejects.toMatchObject({ code: "too_large" });
    });

    it("rejects a file swapped for another one after the stat", async () => {
      await vault.write("Notes/a.md", "a");
      await vault.write("Notes/b.md", "b");
      const identity = await stat(join(vault.root, "Notes/a.md"));
      await expect(
        readCapped(join(vault.root, "Notes/b.md"), 20, { ino: identity.ino, dev: identity.dev }),
      ).rejects.toMatchObject({ code: "io_error" });
    });

    it("returns the whole file when it is under the cap", async () => {
      await vault.write("Notes/whole.md", "y".repeat(5000));
      const identity = await stat(join(vault.root, "Notes/whole.md"));
      const text = await readCapped(join(vault.root, "Notes/whole.md"), 10_000, identity);
      expect(text).toHaveLength(5000);
    });

    const hasMkfifo = spawnSync("mkfifo", ["--help"]).error === undefined;
    it.skipIf(!hasMkfifo)("does not hang on a FIFO swapped in for a note", async () => {
      const fifo = join(vault.root, "Notes/pipe.md");
      expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
      await expect(readCapped(fifo, 20, { ino: 0, dev: 0 })).rejects.toMatchObject({
        code: "io_error",
      });
      expect(await codeOf(fs.readNote("Notes/pipe.md"))).toBe("not_a_note");
    });
  });

  describe("sizes and file types", () => {
    it("rejects a note over the size cap without reading it", async () => {
      await vault.write("Notes/big.md", "x".repeat(2000));
      const small = await createLocalVaultFs({ rootPath: vault.root, maxNoteBytes: 1000 });
      expect(await codeOf(small.readNote("Notes/big.md"))).toBe("too_large");
      expect((await small.statNote("Notes/big.md")).sizeBytes).toBe(2000);
    });

    it("accepts a note exactly at the size cap", async () => {
      await vault.write("Notes/edge.md", "x".repeat(1000));
      const edge = await createLocalVaultFs({ rootPath: vault.root, maxNoteBytes: 1000 });
      expect((await edge.readNote("Notes/edge.md")).content).toHaveLength(1000);
    });

    it("rejects a non-Markdown file", async () => {
      await vault.write("Notes/image.png", "binary");
      await vault.write("Notes/data.json", "{}");
      expect(await codeOf(fs.readNote("Notes/image.png"))).toBe("not_a_note");
      expect(await codeOf(fs.readNote("Notes/data.json"))).toBe("not_a_note");
    });

    it("rejects a Markdown name that is a symlink to a non-Markdown file", async () => {
      await vault.write("Notes/data.txt", "plain");
      await vault.link("Notes/disguise.md", "data.txt");
      expect(await codeOf(fs.readNote("Notes/disguise.md"))).toBe("not_a_note");
      expect((await fs.listNotes()).some((note) => note.path.includes("disguise"))).toBe(false);
    });

    it("rejects a directory named like a note", async () => {
      await vault.write("Notes/folder.md/inner.md", "x");
      expect(await codeOf(fs.readNote("Notes/folder.md"))).toBe("not_a_note");
    });

    it("reports a missing note as not_found", async () => {
      expect(await codeOf(fs.readNote("Notes/missing.md"))).toBe("not_found");
    });
  });

  describe("errors", () => {
    it("never carry a path, a vault location or note text", async () => {
      const failures = [
        fs.readNote(`${vault.root}/Notes/ok.md`),
        fs.readNote("../outside/secret.md"),
        fs.readNote("Finance/taxes.md"),
        fs.readNote("Notes/missing.md"),
      ];
      for (const failure of failures) {
        const error = await failure.catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(VaultError);
        const text = `${JSON.stringify(error)} ${(error as Error).message} ${(error as Error).stack ?? ""}`;
        expect(text).not.toContain(vault.root);
        expect(text).not.toContain("Finance");
        expect(text).not.toContain("taxes");
        expect(text).not.toContain("private");
      }
    });
  });
});

describe("startup check", () => {
  it("reports a missing vault directory", async () => {
    expect(await codeOf(createLocalVaultFs({ rootPath: "/nonexistent/anton-vault-xyz" }))).toBe(
      "vault_unavailable",
    );
  });

  it("reports a vault path that is a file", async () => {
    const vault = await createGeneratedVault();
    try {
      expect(await codeOf(createLocalVaultFs({ rootPath: vault.outsideSecret }))).toBe(
        "vault_unavailable",
      );
    } finally {
      await vault.cleanup();
    }
  });
});

describe("write policy", () => {
  const policy = createVaultPolicy(["Finance"]);

  it.each([
    ["a file in Anton", ["Anton", "note.md"], true],
    ["a nested file in Anton", ["Anton", "2026", "note.md"], true],
    ["a user note", ["Notes", "ok.md"], false],
    ["the Anton folder itself", ["Anton"], false],
    ["a differently cased folder", ["anton", "note.md"], false],
    ["a lookalike folder", ["Anton2", "note.md"], false],
    ["a folder that merely starts with Anton", ["Anton.bak", "note.md"], false],
    ["the vault root", [], false],
    ["an excluded folder inside Anton", ["Anton", "Finance", "x.md"], true],
  ])("%s", (_name, segments, expected) => {
    // An exclusion is vault-relative from the root, so Anton/Finance is a different folder.
    expect(policy.canWrite(segments)).toBe(expected);
  });

  it.each([
    [["Anton", ".obsidian", "x.md"]],
    [["Anton", ".trash", "x.md"]],
    [["Anton", ".OBSIDIAN", "x.md"]],
    [["Anton", "sub", ".trash", "x.md"]],
  ])("denies Obsidian config and trash below Anton: %j", (segments) => {
    expect(policy.canWrite(segments)).toBe(false);
  });

  it("is a separate decision from reading: .obsidian is never writable", () => {
    expect(policy.canWrite([".obsidian", "x.md"])).toBe(false);
  });
});

describe("parseRelativePath", () => {
  it("keeps plain segments and drops dots and empty parts", () => {
    expect(parseRelativePath("./a//b/./c.md")).toEqual(["a", "b", "c.md"]);
  });
});
