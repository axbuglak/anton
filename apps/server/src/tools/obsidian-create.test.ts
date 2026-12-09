import { VaultError } from "@anton/integration-obsidian";
import type { CreateFileRequest } from "@anton/integration-obsidian";
import { toolContractChecks } from "@anton/tool-registry";
import type { DefinedTool } from "@anton/tool-registry";
import type { JsonValue } from "@anton/domain";
import { describe, expect, it } from "vitest";
import type { CreatedNote } from "../memory/memory-service.js";
import { createObsidianCreateTool } from "./obsidian-create.js";

const ARGS = { folder: "Anton/Inbox", title: "Idea", body: "text", tags: ["a"] };

function toolWith(createNote: (request: CreateFileRequest) => Promise<CreatedNote>): DefinedTool {
  return createObsidianCreateTool({ createNote });
}

async function run(tool: DefinedTool, raw: unknown): Promise<JsonValue> {
  const parsed = tool.implementation.parseInput(raw);
  if (!parsed.ok) throw new Error("input rejected");
  return tool.implementation.execute(parsed.value, {
    runId: "run_1",
    conversationId: "conv_01J0ABCDEFGHJKMNPQRSTVWXYZ",
    signal: new AbortController().signal,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    clock: { now: () => new Date("2026-12-09T10:00:00.000Z") },
  });
}

const OK: CreatedNote = {
  path: "Anton/Inbox/Idea.md",
  suffixAdded: false,
  sizeBytes: 5,
  indexed: true,
};

describe("obsidian.create tool", () => {
  it("declares medium risk and the files.write permission", () => {
    const tool = toolWith(() => Promise.resolve(OK));
    expect(tool.metadata).toMatchObject({
      id: "obsidian.create",
      risk: "medium",
      permissions: ["files.write"],
    });
  });

  it("passes the folder and title unchanged and builds the note with fixed frontmatter", async () => {
    let seen: CreateFileRequest | undefined;
    const tool = toolWith((request) => {
      seen = request;
      return Promise.resolve({ ...OK, suffixAdded: true });
    });
    const result = await run(tool, ARGS);
    expect(result).toEqual({
      status: "ok",
      path: "Anton/Inbox/Idea.md",
      suffixAdded: true,
      indexed: true,
    });
    expect(seen?.folder).toBe("Anton/Inbox");
    expect(seen?.title).toBe("Idea");
    expect(seen?.content).toMatch(
      /^---\ncreated_by: anton\ncreated_at: "2026-12-09T10:00:00.000Z"\nsource_conversation: "conv_01J0ABCDEFGHJKMNPQRSTVWXYZ"\ntags: \["a"\]\n---\n\n# Idea\n\ntext\n$/,
    );
  });

  it.each([
    ["invalid_path", "invalid_folder"],
    ["not_writable", "folder_not_allowed"],
    ["path_escapes_vault", "folder_not_allowed"],
    ["too_large", "too_large"],
    ["name_unavailable", "no_free_name"],
    ["io_error", "unavailable"],
  ] as const)("turns a %s vault error into the fixed result %s", async (vaultCode, code) => {
    const tool = toolWith(() => Promise.reject(new VaultError(vaultCode)));
    const result = (await run(tool, ARGS)) as { status: string; code: string; message: string };
    expect(result.status).toBe("error");
    expect(result.code).toBe(code);
    expect(JSON.stringify(result)).not.toContain("Idea");
  });

  it("lets an unexpected error escape instead of hiding it", async () => {
    const tool = toolWith(() => Promise.reject(new Error("disk on fire /secret/path")));
    await expect(run(tool, ARGS)).rejects.toThrow();
  });

  it("rejects bad input before execute", () => {
    const tool = toolWith(() => Promise.reject(new Error("must not run")));
    for (const bad of [
      {},
      { ...ARGS, folder: "" },
      { ...ARGS, title: "" },
      { ...ARGS, body: "x".repeat(50_001) },
      { ...ARGS, tags: ["has space"] },
      { ...ARGS, tags: Array.from({ length: 11 }, (_, index) => `t${String(index)}a`) },
      { ...ARGS, overwrite: true },
      { ...ARGS, path: "Notes/Plan.md" },
    ]) {
      expect(tool.implementation.parseInput(bad).ok).toBe(false);
    }
  });

  it("passes the shared tool contract checks", async () => {
    const tool = toolWith(() => Promise.resolve(OK));
    for (const check of toolContractChecks(tool, {
      validInput: ARGS,
      invalidInputs: [{ folder: "Anton" }, { ...ARGS, surplus: 1 }],
    })) {
      await check.run();
    }
  });
});
