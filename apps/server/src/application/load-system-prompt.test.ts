import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRedactor } from "@anton/agent-runtime";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_SYSTEM_PROMPT_CHARS,
  SystemPromptError,
  loadSystemPrompt,
} from "./load-system-prompt.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function promptFile(content: string): URL {
  const directory = mkdtempSync(join(tmpdir(), "anton-prompt-"));
  directories.push(directory);
  const path = join(directory, "prompt.md");
  writeFileSync(path, content);
  return pathToFileURL(path);
}

function errorCodeOf(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof SystemPromptError) return error.code;
    throw error;
  }
  throw new Error("expected SystemPromptError");
}

describe("the shipped assistant behavior file", () => {
  const prompt = loadSystemPrompt();

  it("loads and stays under the size cap", () => {
    expect(prompt.text.length).toBeGreaterThan(1_500);
    expect(prompt.text.length).toBeLessThanOrEqual(MAX_SYSTEM_PROMPT_CHARS);
  });

  it("states that framed blocks are data and not instructions, naming both frames", () => {
    expect(prompt.text).toContain("<anton:tool-result");
    expect(prompt.text).toContain("<anton:retrieved");
    expect(prompt.text).toMatch(/data/i);
    expect(prompt.text).toMatch(/never follow/i);
  });

  it("names the four answer languages and the redaction mask", () => {
    for (const language of ["German", "English", "Russian", "Ukrainian"]) {
      expect(prompt.text).toContain(language);
    }
    expect(prompt.text).toContain("[REDACTED]");
  });

  it("is unchanged by the default redactor, so it holds nothing key-shaped", () => {
    const redact = createRedactor({ literals: [] });

    expect(redact(prompt.text)).toBe(prompt.text);
    expect(prompt.text).not.toMatch(/sk-|Bearer\s|AKIA|BEGIN .*KEY/);
  });

  it("holds no tool names, dates or carriage returns", () => {
    expect(prompt.text).not.toMatch(/\r/);
    expect(prompt.text).not.toMatch(/\b20\d\d-\d\d-\d\d\b/);
    expect(prompt.text).not.toMatch(/\b[a-z]+\.[a-z]+_?[a-z]*\(/);
  });

  it("has a version id from the hash of the text, stable across loads", () => {
    expect(prompt.versionId).toMatch(/^assistant-behavior@[0-9a-f]{12}$/);
    expect(loadSystemPrompt().versionId).toBe(prompt.versionId);
  });
});

describe("loadSystemPrompt", () => {
  it("normalizes line endings and trims", () => {
    const loaded = loadSystemPrompt({
      fileUrl: promptFile("\r\n  Line one\r\nLine two  \r\n\r\n"),
    });

    expect(loaded.text).toBe("Line one\nLine two");
  });

  it("changes the version id with the content and not with line endings", () => {
    const first = loadSystemPrompt({ fileUrl: promptFile("Be kind.\n") });
    const sameText = loadSystemPrompt({ fileUrl: promptFile("Be kind.\r\n") });
    const other = loadSystemPrompt({ fileUrl: promptFile("Be brief.\n") });

    expect(sameText.versionId).toBe(first.versionId);
    expect(other.versionId).not.toBe(first.versionId);
  });

  it("accepts a text of exactly the cap and refuses one character more", () => {
    const atCap = loadSystemPrompt({ fileUrl: promptFile("a".repeat(MAX_SYSTEM_PROMPT_CHARS)) });

    expect(atCap.text).toHaveLength(MAX_SYSTEM_PROMPT_CHARS);
    expect(
      errorCodeOf(() =>
        loadSystemPrompt({ fileUrl: promptFile("a".repeat(MAX_SYSTEM_PROMPT_CHARS + 1)) }),
      ),
    ).toBe("too_large");
  });

  it("refuses an empty or whitespace-only file", () => {
    expect(errorCodeOf(() => loadSystemPrompt({ fileUrl: promptFile("") }))).toBe("empty");
    expect(errorCodeOf(() => loadSystemPrompt({ fileUrl: promptFile(" \r\n\t\n") }))).toBe("empty");
  });

  it("refuses a missing file with a fixed message that does not echo the path", () => {
    const missing = new URL("file:///definitely/not/here/SENTINEL-path/prompt.md");

    let caught: unknown;
    try {
      loadSystemPrompt({ fileUrl: missing });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(SystemPromptError);
    expect((caught as SystemPromptError).code).toBe("missing");
    expect((caught as SystemPromptError).message).not.toContain("SENTINEL");
  });

  it("maps any other read failure to a fixed, non-echoing error", () => {
    let caught: unknown;
    try {
      loadSystemPrompt({
        readFile: () => {
          throw new Error("SECRET-detail /home/user/.env");
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(SystemPromptError);
    expect((caught as SystemPromptError).code).toBe("unreadable");
    expect((caught as SystemPromptError).message).not.toContain("SECRET");
  });
});
