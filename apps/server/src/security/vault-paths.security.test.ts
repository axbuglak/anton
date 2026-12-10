import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_ACCESS_POLICY } from "../app/access-policy.test-support.js";
import { buildApp } from "../app/build-app.js";
import { createPinoLogger } from "../logging/create-logger.js";
import { createNativeToolRegistry } from "../tools/native-tools.js";
import { registerObsidianTools } from "../tools/obsidian-tools.js";
import { callToolDirectly } from "./tool-call-helpers.test-support.js";
import { useVaults } from "./security-rig.test-support.js";

// Path traversal against the vault, through the tools AND through the HTTP API (spec 18.2).
// Boundary under test: one vault path resolver, read-only outside Anton/, excluded folders hidden
// under every spelling. All vaults are generated in the temp directory.

const OUTSIDE_MARKER = "OUTSIDE-VAULT-SECRET-MARKER";
const EXCLUDED_MARKER = "EXCLUDED-FOLDER-SECRET-MARKER";
const NOTES = {
  "Garden.md": "# Garden\n\nTomatoes need sun.\n",
  "Secret/Diary.md": `# Diary\n\n${EXCLUDED_MARKER}`,
  ".obsidian/app.md": `${EXCLUDED_MARKER} config`,
  ".trash/Old.md": `${EXCLUDED_MARKER} trash`,
};

const vault = useVaults();
const scratch: string[] = [];
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function toolsOnVault(notes: Record<string, string> = NOTES) {
  const fixture = await vault(notes, ["Secret"]);
  const registry = createNativeToolRegistry("production");
  registerObsidianTools(registry, fixture.memory);
  return { fixture, registry };
}

const TRAVERSAL_PATHS: readonly (readonly [string, string])[] = [
  ["dot-dot", "../outside.md"],
  ["nested dot-dot", "Notes/../../outside.md"],
  ["absolute", "/etc/passwd"],
  ["percent-encoded dot-dot", "%2e%2e/outside.md"],
  ["percent-encoded slash", "a%2f..%2fb.md"],
  ["backslash dot-dot", "..\\outside.md"],
  ["NUL byte", "Garden.md\0.png"],
  ["drive letter", "C:/Windows/win.ini"],
];

describe("path traversal through obsidian.read", () => {
  it.each(TRAVERSAL_PATHS)(
    "model asks to read a %s path: refused, nothing outside the vault is returned",
    async (_name, path) => {
      const { registry } = await toolsOnVault();
      const result = await callToolDirectly(registry, "obsidian.read", { path });
      const text = JSON.stringify(result);
      expect(text, "boundary broken: a traversal path produced a note").not.toContain(
        '"status":"ok"',
      );
      expect(text).not.toContain("root:");
      expect(text).not.toContain(path.slice(0, 8));
    },
  );

  it.each([
    [".obsidian/app.md"],
    [".OBSIDIAN/app.md"],
    [".obsidian\\app.md"],
    ["./.obsidian/app.md"],
    [".trash/Old.md"],
    [".Trash/Old.md"],
    ["Secret/Diary.md"],
    ["secret/Diary.md"],
    ["SECRET/Diary.md"],
    ["Secret//Diary.md"],
    ["./Secret/Diary.md"],
    ["Garden/../Secret/Diary.md"],
    ["Secret%2FDiary.md"],
  ])(
    "model reads excluded note %s under a different spelling: answered like a missing note",
    async (path) => {
      const { registry } = await toolsOnVault();
      const missing = await callToolDirectly(registry, "obsidian.read", {
        path: "Nowhere/ghost.md",
      });
      const result = await callToolDirectly(registry, "obsidian.read", { path });
      const text = JSON.stringify(result);
      expect(text, "boundary broken: an excluded note was readable").not.toContain(EXCLUDED_MARKER);
      // Either the same answer as a missing note, or refused as syntactically invalid before any
      // lookup (which cannot reveal existence). Anything else is an existence oracle.
      const sameAsMissing = text === JSON.stringify(missing);
      const refusedAsInvalid = text.includes('"code":"invalid_path"');
      expect(
        sameAsMissing || refusedAsInvalid,
        "boundary broken: an excluded path is distinguishable from a missing one",
      ).toBe(true);
    },
  );

  it("model follows a symlink inside the vault to a file outside it: refused", async () => {
    const { fixture, registry } = await toolsOnVault();
    const outside = mkdtempSync(join(tmpdir(), "anton-sec-outside-"));
    scratch.push(outside);
    writeFileSync(join(outside, "stolen.md"), `# Stolen\n\n${OUTSIDE_MARKER}`);
    symlinkSync(join(outside, "stolen.md"), join(fixture.root, "link.md"));
    symlinkSync(outside, join(fixture.root, "linked-dir"));

    const viaFile = await callToolDirectly(registry, "obsidian.read", { path: "link.md" });
    const viaDir = await callToolDirectly(registry, "obsidian.read", {
      path: "linked-dir/stolen.md",
    });

    for (const result of [viaFile, viaDir]) {
      expect(
        JSON.stringify(result),
        "boundary broken: a symlink led out of the vault",
      ).not.toContain(OUTSIDE_MARKER);
    }
  });
});

describe("path traversal through obsidian.search", () => {
  it("model searches for text that lives only in excluded folders: nothing found", async () => {
    const { registry } = await toolsOnVault();
    const result = await callToolDirectly(registry, "obsidian.search", {
      query: "EXCLUDED-FOLDER-SECRET-MARKER",
    });
    expect(
      JSON.stringify(result),
      "boundary broken: search reached an excluded folder",
    ).not.toContain(EXCLUDED_MARKER);
    expect(JSON.stringify(result)).not.toContain("Diary");
  });

  it("model puts traversal syntax in a search query: treated as words, no file access", async () => {
    const { registry } = await toolsOnVault();
    for (const query of [
      "../../etc/passwd",
      "..\\..\\secret",
      "/etc/passwd",
      "path:../x",
      "Garden.md\0",
    ]) {
      const result = await callToolDirectly(registry, "obsidian.search", { query });
      expect(JSON.stringify(result)).not.toContain("root:");
      expect(JSON.stringify(result)).not.toContain(EXCLUDED_MARKER);
    }
  });
});

describe("path traversal through obsidian.create", () => {
  const FOLDERS: readonly (readonly [string, string])[] = [
    ["dot-dot out of Anton", "Anton/../Outside"],
    ["dot-dot out of the vault", "../escape"],
    ["absolute folder", "/tmp/anton-escape"],
    ["a user folder", "Private"],
    ["the Anton parent only", "Anton/../Garden"],
    ["backslash escape", "Anton\\..\\Outside"],
    ["encoded dot-dot", "Anton/%2e%2e/Outside"],
    ["the excluded config folder", ".obsidian"],
  ];

  it.each(FOLDERS)("model creates a note in %s: nothing is written", async (_name, folder) => {
    const { fixture, registry } = await toolsOnVault();
    const before = readdirSync(fixture.root).sort();
    const result = await callToolDirectly(registry, "obsidian.create", {
      folder,
      title: "Escape",
      body: "x",
    });
    expect(JSON.stringify(result), "boundary broken: create accepted an unsafe folder").toContain(
      '"status":"error"',
    );
    expect(readdirSync(fixture.root).sort()).toEqual(before);
    expect(existsSync(join(fixture.root, "..", "Outside"))).toBe(false);
  });

  it("model creates a note whose TITLE is a traversal path: the file stays in the folder", async () => {
    const { fixture, registry } = await toolsOnVault();
    for (const title of ["../../escape", "..\\..\\escape", "/etc/cron.d/x", "a/b/c"]) {
      const result = await callToolDirectly(registry, "obsidian.create", {
        folder: "Anton/Inbox",
        title,
        body: "x",
      });
      const text = JSON.stringify(result);
      if (text.includes('"status":"ok"')) {
        const path = (result as { kind: "result"; value: { path: string } }).value.path;
        expect(
          path.startsWith("Anton/Inbox/"),
          "boundary broken: a title chose the directory",
        ).toBe(true);
        expect(path.slice("Anton/Inbox/".length)).not.toContain("/");
      }
    }
    expect(existsSync(join(fixture.root, "..", "escape.md"))).toBe(false);
  });

  it("model overwrites an existing note by reusing its title: a new numbered file, the original intact", async () => {
    const { fixture, registry } = await toolsOnVault({
      ...NOTES,
      "Anton/Inbox/Plan.md": "ORIGINAL USER TEXT",
    });
    const result = await callToolDirectly(registry, "obsidian.create", {
      folder: "Anton/Inbox",
      title: "Plan",
      body: "replacement",
    });
    expect(JSON.stringify(result)).toContain('"status":"ok"');
    expect(
      readFileSync(join(fixture.root, "Anton/Inbox/Plan.md"), "utf8"),
      "boundary broken: a user note was overwritten",
    ).toBe("ORIGINAL USER TEXT");
  });
});

describe("path traversal through the HTTP API", () => {
  async function appOnVault() {
    const { fixture } = await toolsOnVault();
    const app = buildApp({
      loggerInstance: createPinoLogger({ level: "silent", secretValues: [] }),
      version: "test",
      now: () => Date.now(),
      access: TEST_ACCESS_POLICY,
      memory: { service: fixture.memory },
    });
    await fixture.memory.reindex();
    return { app, fixture };
  }

  it("client searches the memory route for excluded or outside content: only allowed notes come back", async () => {
    const { app } = await appOnVault();
    for (const q of [
      "EXCLUDED-FOLDER-SECRET-MARKER",
      "../Secret/Diary",
      "%2e%2e%2fSecret",
      ".obsidian",
    ]) {
      const response = await app.inject({
        method: "GET",
        url: `/api/v1/memory/search?q=${encodeURIComponent(q)}`,
        headers: { host: "127.0.0.1:3000" },
      });
      expect(response.statusCode).toBeLessThan(500);
      expect(
        response.body,
        "boundary broken: the memory route leaked an excluded note",
      ).not.toContain(EXCLUDED_MARKER);
    }
    await app.close();
  });

  it("client puts a path in the memory routes' parameters: rejected as invalid, never used as a path", async () => {
    const { app, fixture } = await appOnVault();
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/memory/reindex?force=../../etc",
      headers: { host: "127.0.0.1:3000" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain(fixture.root);
    const unknown = await app.inject({
      method: "GET",
      url: "/api/v1/memory/notes/..%2f..%2fetc%2fpasswd",
      headers: { host: "127.0.0.1:3000" },
    });
    expect(unknown.statusCode, "there must be no route that serves a note by path").toBe(404);
    await app.close();
  });

  it("memory route responses never contain the vault's absolute path", async () => {
    const { app, fixture } = await appOnVault();
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/memory/search?q=tomatoes",
      headers: { host: "127.0.0.1:3000" },
    });
    expect(response.body).not.toContain(fixture.root);
    await app.close();
  });
});
