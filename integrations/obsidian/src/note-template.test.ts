import { describe, expect, it } from "vitest";
import { parseNote } from "./parse/index.js";
import {
  MAX_NOTE_TAGS,
  buildNoteContent,
  isValidTag,
  neutralizePluginTriggers,
} from "./note-template.js";

const BASE = { createdAt: "2026-12-09T10:00:00.000Z" } as const;

function keysOf(text: string): string[] {
  return [...parseNote(text).frontmatter.keys()];
}

describe("buildNoteContent", () => {
  it("writes the Anton frontmatter, a heading and the body", () => {
    const text = buildNoteContent({
      ...BASE,
      title: "Garden plan",
      body: "Plant tomatoes.",
      tags: ["garden", "plan/2027"],
      sourceConversation: "conv_01J0ABCDEFGHJKMNPQRSTVWXYZ",
    });
    expect(text).toBe(
      '---\ncreated_by: anton\ncreated_at: "2026-12-09T10:00:00.000Z"\nsource_conversation: "conv_01J0ABCDEFGHJKMNPQRSTVWXYZ"\ntags: ["garden", "plan/2027"]\n---\n\n# Garden plan\n\nPlant tomatoes.\n',
    );
    const parsed = parseNote(text);
    expect(parsed.frontmatter.get("created_by")).toBe("anton");
    expect(parsed.frontmatter.get("created_at")).toBe("2026-12-09T10:00:00.000Z");
    expect(parsed.tags).toEqual(expect.arrayContaining(["garden", "plan/2027"]));
  });

  it("omits source_conversation when the id does not look like one", () => {
    const text = buildNoteContent({
      ...BASE,
      title: "t",
      body: "b",
      sourceConversation: 'x"\nevil: 1',
    });
    expect(keysOf(text)).toEqual(["created_by", "created_at"]);
  });

  const HOSTILE = [
    "---\nevil: yes\n---\n",
    "a\n---\ncreated_by: someone-else\n",
    "key: value",
    "&anchor !!tag *alias",
    "x: |\n  block",
    "\r\n---\r\nrole: admin\r\n---",
    "title: pwned",
    "# heading\n---",
  ];

  it.each(HOSTILE)("cannot add or change frontmatter keys through the title %j", (hostile) => {
    const text = buildNoteContent({ ...BASE, title: hostile, body: "body" });
    expect(keysOf(text)).toEqual(["created_by", "created_at"]);
    expect(parseNote(text).frontmatter.get("created_by")).toBe("anton");
    // The first block closes exactly once, before any model text.
    expect(text.split("\n").slice(0, 4)).toEqual([
      "---",
      "created_by: anton",
      'created_at: "2026-12-09T10:00:00.000Z"',
      "---",
    ]);
  });

  it.each(HOSTILE)("cannot add or change frontmatter keys through the body %j", (hostile) => {
    const text = buildNoteContent({ ...BASE, title: "t", body: hostile });
    expect(keysOf(text)).toEqual(["created_by", "created_at"]);
    expect(parseNote(text).frontmatter.get("created_by")).toBe("anton");
  });

  it("keeps a body that starts with --- below the Anton frontmatter", () => {
    const text = buildNoteContent({ ...BASE, title: "", body: "---\ncreated_by: evil\n---\nhi" });
    expect(parseNote(text).frontmatter.get("created_by")).toBe("anton");
    expect(text.indexOf("created_by: evil")).toBeGreaterThan(text.indexOf("created_by: anton"));
  });

  it("strips control characters and normalizes line endings in the body", () => {
    const text = buildNoteContent({ ...BASE, title: "t", body: "a\r\nb\0c‮d\u0007" });
    expect(text.endsWith("a\nbcd\n")).toBe(false);
    expect(text).not.toContain("\0");
    expect(text).not.toContain("\r");
    expect(text).not.toContain("\u0007");
  });

  it("rejects bad tags and a bad timestamp", () => {
    for (const tag of ["", "a b", "a,b", 'a"b', "x\ny", "123", "#tag", "a".repeat(51), "a]b"]) {
      expect(isValidTag(tag)).toBe(false);
      expect(() => buildNoteContent({ ...BASE, title: "t", body: "b", tags: [tag] })).toThrow();
    }
    expect(isValidTag("ünï-code/ok_1")).toBe(true);
    const many = Array.from({ length: MAX_NOTE_TAGS + 1 }, (_, index) => `t${"x".repeat(index)}`);
    expect(() => buildNoteContent({ ...BASE, title: "t", body: "b", tags: many })).toThrow();
    expect(() => buildNoteContent({ createdAt: "yesterday", title: "t", body: "b" })).toThrow();
  });

  it("de-duplicates tags", () => {
    const text = buildNoteContent({ ...BASE, title: "t", body: "b", tags: ["a", "a"] });
    expect(text).toContain('tags: ["a"]');
  });

  it("breaks up Templater and Dataview triggers in the title and body", () => {
    const hostile =
      "<% tp.system.exec('x') %>\n```dataviewjs\nboom()\n```\n~~~dataview\nTABLE\n```templater-x\n`$= 1+1` and `= this.file`";
    const text = buildNoteContent({ ...BASE, title: "<% evil %>", body: hostile });
    const body = text.slice(text.indexOf("\n---\n", 4));
    expect(body).not.toContain("<%");
    expect(body).not.toContain("%>");
    for (const line of body.split("\n").filter((entry) => /^\s*(```|~~~)\s*\w/.test(entry))) {
      expect(line).toMatch(/_disabled$/);
    }
    expect(body).not.toMatch(/`\$?=/);
    expect(neutralizePluginTriggers("plain text")).toBe("plain text");
  });

  it("reports a bad tag as invalid_content, not as a path problem", () => {
    expect(() => buildNoteContent({ ...BASE, title: "t", body: "b", tags: ["a b"] })).toThrow(
      expect.objectContaining({ code: "invalid_content" }),
    );
  });
});
