import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLocalVaultFs } from "./local-vault-fs.js";
import type { VaultFs } from "./vault-fs.js";
import { createGeneratedVault, type GeneratedVault } from "./testing/generated-vault.js";

describe("local vault", () => {
  let vault: GeneratedVault;
  let fs: VaultFs;

  beforeEach(async () => {
    vault = await createGeneratedVault();
    await vault.write("Inbox.md", "# Inbox\nhello");
    await vault.write("Projects/Anton/plan.md", "plan");
    await vault.write("Projects/readme.txt", "not a note");
    await vault.write("Projects/Upper.MD", "upper-case extension");
    await vault.write("Private/secret.md", "hidden");
    await vault.write(".obsidian/app.json", "{}");
    await vault.write(".trash/old.md", "old");
    fs = await createLocalVaultFs({ rootPath: vault.root, excludedFolders: ["Private"] });
  });

  afterEach(async () => {
    await vault.cleanup();
  });

  it("lists Markdown notes only, sorted, without excluded folders", async () => {
    const paths = (await fs.listNotes()).map((note) => note.path);
    expect(paths).toEqual(["Inbox.md", "Projects/Anton/plan.md", "Projects/Upper.MD"]);
  });

  it("lists sizes and UTC ISO modification times without bodies", async () => {
    const [first] = await fs.listNotes();
    expect(first).toEqual({
      path: "Inbox.md",
      sizeBytes: 13,
      modifiedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/) as string,
    });
  });

  it("reads a note", async () => {
    const note = await fs.readNote("Inbox.md");
    expect(note.content).toBe("# Inbox\nhello");
    expect(note.path).toBe("Inbox.md");
  });

  it("reads a nested note, tolerating a leading ./", async () => {
    expect((await fs.readNote("./Projects/Anton/plan.md")).content).toBe("plan");
  });

  it("stats a note without reading it", async () => {
    expect(await fs.statNote("Inbox.md")).toMatchObject({ path: "Inbox.md", sizeBytes: 13 });
  });

  it("lists an empty vault", async () => {
    const empty = await createGeneratedVault();
    try {
      expect(await (await createLocalVaultFs({ rootPath: empty.root })).listNotes()).toEqual([]);
    } finally {
      await empty.cleanup();
    }
  });

  it("reads multibyte text intact", async () => {
    await vault.write("Тест.md", "Привет, мир ✓");
    expect((await fs.readNote("Тест.md")).content).toBe("Привет, мир ✓");
  });
});
