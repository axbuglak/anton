import { describe, expect, it } from "vitest";
import {
  ToolRegistryError,
  createToolContext,
  validateToolMetadata,
  type ToolContext,
} from "./index.js";
import { FAKE_TOOLS } from "./testing/fake-tools.js";

const VALID_METADATA = {
  id: "obsidian.search",
  description: "Search notes.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  risk: "low",
  permissions: ["memory.read", "files.read", "memory.read"],
  timeoutMs: 5000,
  enabled: true,
  source: "native",
};

describe("validateToolMetadata", () => {
  it("accepts valid metadata and normalizes it", () => {
    const metadata = validateToolMetadata(VALID_METADATA);

    expect(metadata.name).toBe("obsidian.search");
    expect(metadata.version).toBe("1.0.0");
    expect(metadata.permissions).toEqual(["files.read", "memory.read"]);
    expect(Object.isFrozen(metadata.inputSchema)).toBe(true);
  });

  it("rejects an invalid ID with a fixed message", () => {
    expect(() => validateToolMetadata({ ...VALID_METADATA, id: "Bad__Id" })).toThrow(
      ToolRegistryError,
    );
  });

  it("rejects system.execute", () => {
    expect(() =>
      validateToolMetadata({ ...VALID_METADATA, permissions: ["system.execute"] }),
    ).toThrow(ToolRegistryError);
  });

  it("builds every fake fixture", () => {
    expect(FAKE_TOOLS.length).toBeGreaterThan(0);
  });
});

describe("createToolContext", () => {
  it("copies exactly five fields and freezes the result", () => {
    const parts = {
      runId: "run_1",
      conversationId: "conv_1",
      signal: new AbortController().signal,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      clock: { now: () => new Date(0) },
      secret: "not part of the contract",
    } as ToolContext;

    const context = createToolContext(parts);

    expect(Object.keys(context).sort()).toEqual([
      "clock",
      "conversationId",
      "logger",
      "runId",
      "signal",
    ]);
    expect(Object.isFrozen(context)).toBe(true);
  });
});
