import { escapeForFrame } from "@anton/agent-runtime";
import { toolContractChecks } from "@anton/tool-registry";
import type { DefinedTool } from "@anton/tool-registry";
import type { JsonValue } from "@anton/domain";
import { afterEach, describe, expect, it } from "vitest";
import { NOTE_TRUST_LABEL } from "./obsidian-search.js";
import {
  OBSIDIAN_READ_MAX_TEXT_CHARS,
  OBSIDIAN_READ_TOOL_ID,
  createObsidianReadTool,
} from "./obsidian-read.js";
import { createVaultFixture } from "./obsidian-fixtures.test-support.js";
import type { VaultFixture } from "./obsidian-fixtures.test-support.js";

const LONG_LINE_COUNT = 2_000;
const longNote = Array.from(
  { length: LONG_LINE_COUNT },
  (_, i) => `line ${String(i + 1)} filler text`,
).join("\n");

const NOTES: Record<string, string> = {
  "Garden.md":
    "---\ntitle: My Garden\ntags: [plants, sun]\n---\n# Garden\n\nTomatoes need sun.\n\n## Roses\n\nRoses prefer shade.\n\n## Herbs\n\nBasil.\n\n## Roses\n\nSecond roses section.\n",
  "Long.md": longNote,
  "OneLine.md": "x".repeat(OBSIDIAN_READ_MAX_TEXT_CHARS * 2),
  "Huge.md": "y".repeat(1024 * 1024 + 10),
  "Secret/Diary.md": "private",
  ".obsidian/app.md": "config",
  ".trash/Old.md": "trash",
  "Other.txt": "not a note",
};

const open: VaultFixture[] = [];
afterEach(async () => {
  for (const fixture of open.splice(0)) await fixture.close();
});

async function setup() {
  const fixture = await createVaultFixture(NOTES, ["Secret"]);
  open.push(fixture);
  return createObsidianReadTool(fixture.memory.notes);
}

async function run(tool: DefinedTool, raw: unknown): Promise<Record<string, JsonValue>> {
  const parsed = tool.implementation.parseInput(raw);
  if (!parsed.ok) throw new Error("input rejected");
  const result = await tool.implementation.execute(parsed.value, {
    runId: "run_1",
    conversationId: "conv_1",
    signal: new AbortController().signal,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    clock: { now: () => new Date(0) },
  });
  return result as Record<string, JsonValue>;
}

describe(OBSIDIAN_READ_TOOL_ID, () => {
  it("declares risk low and the memory.read permission", async () => {
    const tool = await setup();
    expect(tool.metadata.risk).toBe("low");
    expect(tool.metadata.permissions).toEqual(["memory.read"]);
  });

  it("returns the body with the frontmatter separated, the path and the trust label", async () => {
    const result = await run(await setup(), { path: "Garden.md" });
    expect(result).toMatchObject({
      status: "ok",
      trust: NOTE_TRUST_LABEL,
      path: "Garden.md",
      title: "My Garden",
      truncated: false,
    });
    expect(result["frontmatter"]).toEqual([
      { key: "title", value: "My Garden" },
      { key: "tags", value: ["plants", "sun"] },
    ]);
    expect(result["text"]).toContain("Tomatoes need sun.");
    expect(result["text"]).not.toContain("title: My Garden");
  });

  it("reads one section by heading, up to the next heading of the same level", async () => {
    const result = await run(await setup(), { path: "Garden.md", heading: "Herbs" });
    expect(result["text"]).toBe("## Herbs\n\nBasil.\n");
    expect(result["selection"]).toMatchObject({ kind: "heading", headingMatches: 1 });
  });

  it("returns the first of duplicate headings and says how many matched", async () => {
    const result = await run(await setup(), { path: "Garden.md", heading: "Roses" });
    expect(result["text"]).toContain("Roses prefer shade.");
    expect(result["text"]).not.toContain("Second roses");
    expect(result["selection"]).toMatchObject({ headingMatches: 2 });
  });

  it("answers a missing heading with the headings that exist", async () => {
    const result = await run(await setup(), { path: "Garden.md", heading: "Nope" });
    expect(result).toMatchObject({ status: "error", code: "heading_not_found" });
    expect(result["availableHeadings"]).toEqual(["Garden", "Roses", "Herbs", "Roses"]);
  });

  it("reads a line range", async () => {
    const result = await run(await setup(), {
      path: "Long.md",
      range: { startLine: 3, endLine: 4 },
    });
    expect(result["text"]).toBe("line 3 filler text\nline 4 filler text");
    expect(result["lines"]).toEqual({ from: 3, to: 4, total: LONG_LINE_COUNT });
  });

  it("clamps an end line past the end and refuses a start line past the end", async () => {
    const tool = await setup();
    const clamped = await run(tool, { path: "Garden.md", range: { startLine: 1, endLine: 99999 } });
    expect(clamped["status"]).toBe("ok");
    const out = await run(tool, { path: "Garden.md", range: { startLine: 99999 } });
    expect(out).toMatchObject({ status: "error", code: "range_out_of_bounds" });
  });

  it("caps the text, says so, and tells the model how to continue", async () => {
    const tool = await setup();
    const first = await run(tool, { path: "Long.md" });
    expect(first["truncated"]).toBe(true);
    expect((first["text"] as string).length).toBeLessThanOrEqual(OBSIDIAN_READ_MAX_TEXT_CHARS);
    const notice = first["notice"] as string;
    expect(notice).toContain(`${String(OBSIDIAN_READ_MAX_TEXT_CHARS)} characters`);
    const lastLine = (first["lines"] as { to: number }).to;
    expect(notice).toContain(`"startLine": ${String(lastLine + 1)}`);

    const next = await run(tool, { path: "Long.md", range: { startLine: lastLine + 1 } });
    expect((next["text"] as string).startsWith(`line ${String(lastLine + 1)} `)).toBe(true);
  });

  it("reads one very long line in slices that join back to the original", async () => {
    const tool = await setup();
    let joined = "";
    let args: Record<string, JsonValue> = { path: "OneLine.md" };
    for (let round = 0; round < 10; round += 1) {
      const result = await run(tool, args);
      joined += result["text"] as string;
      if (result["truncated"] !== true) break;
      expect(result["notice"]).toContain(`${String(OBSIDIAN_READ_MAX_TEXT_CHARS)} characters`);
      const next = result["next"] as JsonValue;
      args = { path: "OneLine.md", range: next };
    }
    expect(joined).toBe("x".repeat(OBSIDIAN_READ_MAX_TEXT_CHARS * 2));
  });

  it("follows the advertised continuation through surrogate pairs, CRLF and escape-heavy text", async () => {
    const tool = await setup();
    const original = `${"😀".repeat(6000)}\r\n${'q"\\<>&\u0007'.repeat(3000)}\r\nlast line`;
    const expectedLines = original.split("\r\n");
    const fixture = await createVaultFixture({ "Tricky.md": original });
    open.push(fixture);
    const trickyTool = createObsidianReadTool(fixture.memory.notes);
    let args: Record<string, JsonValue> = { path: "Tricky.md" };
    const pieces: string[] = [];
    // "\n" when a piece starts a new line, "" when it continues a cut line.
    const joiners: string[] = [];
    for (let round = 0; round < 60; round += 1) {
      const result = await run(trickyTool, args);
      expect(result["status"]).toBe("ok");
      pieces.push(result["text"] as string);
      joiners.push(pieces.length > 1 && !("startChar" in (args["range"] as object)) ? "\n" : "");
      // The whole result as the model gets it: JSON, escaped for the frame, under the default cap.
      expect(escapeForFrame(JSON.stringify(result)).length).toBeLessThan(20_000);
      if (result["truncated"] !== true) break;
      expect(result["notice"]).toContain("Continue with range");
      args = { path: "Tricky.md", range: result["next"] as Record<string, JsonValue> };
    }
    expect(tool).toBeDefined();
    const rebuilt = pieces.map((piece, index) => (joiners[index] ?? "") + piece).join("");
    expect(rebuilt).toBe(expectedLines.join("\n"));
    // No lone surrogate anywhere.
    for (const piece of pieces) {
      expect(piece).not.toMatch(
        /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/,
      );
    }
    expect(pieces.length).toBeGreaterThan(3);
  });

  it("moves a start offset that lands inside a surrogate pair to the next code point", async () => {
    const fixture = await createVaultFixture({ "Emoji.md": "a😀b" });
    open.push(fixture);
    const result = await run(createObsidianReadTool(fixture.memory.notes), {
      path: "Emoji.md",
      range: { startLine: 1, startChar: 2 },
    });
    expect(result["text"]).toBe("b");
  });

  it("refuses a start offset past the end of the line", async () => {
    const result = await run(await setup(), {
      path: "Garden.md",
      range: { startLine: 1, startChar: 9999 },
    });
    expect(result).toMatchObject({ status: "error", code: "range_out_of_bounds" });
  });

  it("says when frontmatter entries were left out", async () => {
    const many = Array.from({ length: 200 }, (_, i) => `key${String(i)}: ${"v".repeat(40)}`);
    const fixture = await createVaultFixture({ "Fm.md": `---\n${many.join("\n")}\n---\nbody` });
    open.push(fixture);
    const result = await run(createObsidianReadTool(fixture.memory.notes), { path: "Fm.md" });
    expect(result["frontmatterTruncated"]).toBe(true);
    expect(result["frontmatterOmittedEntries"]).toBeGreaterThan(0);
    expect(result["text"]).toBe("body");
  });

  it("labels the heading list of a heading_not_found result as note content", async () => {
    const result = await run(await setup(), { path: "Garden.md", heading: "Nope" });
    expect(result["trust"]).toBe(NOTE_TRUST_LABEL);
  });

  it("answers a note over the vault size cap with a typed result, not a crash", async () => {
    expect(await run(await setup(), { path: "Huge.md" })).toMatchObject({
      status: "error",
      code: "too_large",
    });
  });

  it("answers a missing note with a typed not-found result and no path", async () => {
    const result = await run(await setup(), { path: "Missing/Ghost.md" });
    expect(result).toMatchObject({ status: "error", code: "not_found" });
    expect(JSON.stringify(result)).not.toContain("Ghost");
  });

  it.each([
    ["dot-dot", "../outside.md"],
    ["nested dot-dot", "Notes/../../outside.md"],
    ["absolute", "/etc/passwd"],
    ["encoded dot-dot", "%2e%2e/outside.md"],
    ["encoded slash", "a%2f..%2fb.md"],
    ["NUL", "Garden.md\0.png"],
    ["backslash", "..\\outside.md"],
    ["drive path", "C:/Windows/win.ini"],
  ])("rejects a %s path without echoing it", async (_name, path) => {
    const result = await run(await setup(), { path });
    expect(result["status"]).toBe("error");
    expect(["invalid_path", "not_found"]).toContain(result["code"]);
    expect(JSON.stringify(result)).not.toContain(path.slice(0, 6));
  });

  it("answers an excluded folder exactly like a missing note, so existence cannot be probed", async () => {
    const tool = await setup();
    const missing = await run(tool, { path: "Nowhere/ghost.md" });
    expect(missing).toMatchObject({ status: "error", code: "not_found" });
    for (const path of [
      ".obsidian/app.md",
      ".trash/Old.md",
      "Secret/Diary.md",
      "Secret/no-such-folder/x.md",
      ".obsidian/no-such-folder/x.md",
    ]) {
      const result = await run(tool, { path });
      expect(JSON.stringify(result)).toBe(JSON.stringify(missing));
    }
    expect(JSON.stringify(missing)).not.toContain("private");
  });

  it("refuses a file that is not a Markdown note", async () => {
    expect(await run(await setup(), { path: "Other.txt" })).toMatchObject({ code: "not_a_note" });
  });

  it.each([
    [{ path: "" }],
    [{ path: "a".repeat(513) }],
    [{ path: "a.md", extra: 1 }],
    [{ path: "a.md", heading: "x", range: { startLine: 1 } }],
    [{ path: "a.md", range: { startLine: 0 } }],
    [{ path: "a.md", range: { startLine: 5, endLine: 2 } }],
    [{ path: "a.md", range: { startLine: 1.5 } }],
    [{ path: "a.md", range: { startLine: 1, extra: true } }],
    [{ path: "a.md", range: { startLine: 2_000_000 } }],
    [{}],
  ])("rejects the arguments %j", async (raw) => {
    const tool = await setup();
    expect(tool.implementation.parseInput(raw).ok).toBe(false);
  });

  it("passes the shared tool contract checks", async () => {
    const tool = await setup();
    for (const check of toolContractChecks(tool, {
      validInput: { path: "Garden.md" },
      invalidInputs: [{ path: "" }, { path: "zzqq.md", surplusKey: 1 }, {}],
    })) {
      await check.run();
    }
  });
});
