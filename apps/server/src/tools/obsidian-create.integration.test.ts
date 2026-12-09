import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createRealScheduler, createToolExecutor } from "@anton/agent-runtime";
import type { PolicyGate } from "@anton/agent-runtime";
import type { JsonObject, Permission } from "@anton/domain";
import { parsePolicyConfig } from "@anton/policy";
import { afterEach, describe, expect, it } from "vitest";
import { createTestPolicy } from "../policy/test-policy.test-support.js";
import { textScript, useChatHarness } from "../application/chat-test-harness.js";
import type { ToolStackParts } from "../application/chat-test-harness.js";
import { createToolDiscovery } from "../application/tool-discovery.js";
import { createNativeToolRegistry } from "./native-tools.js";
import { createVaultFixture } from "./obsidian-fixtures.test-support.js";
import type { VaultFixture } from "./obsidian-fixtures.test-support.js";
import { registerObsidianTools, registerVaultToolsAndGrants } from "./obsidian-tools.js";

// Real chat service, loop, pipeline, SQLite, search index and a generated vault. Only the model is
// scripted. The real policy engine (P5-01) answers `require_approval` for this tool by default and
// there is no approval path yet, so the default install cannot write. The tests that prove the
// write path end to end use the one legitimate way past it: a policy FILE the user wrote that sets
// `tools["obsidian.create"] = "allow"`. No approval is faked.

const createHarness = useChatHarness();
const READ_AND_WRITE: ReadonlySet<Permission> = new Set<Permission>(["memory.read", "files.write"]);
const USER_ALLOWS_CREATE: PolicyGate = createTestPolicy({
  config: parsePolicyConfig('{"version":1,"tools":{"obsidian.create":"allow"}}'),
});

const USER_NOTES = {
  "Garden.md": "# Garden\n\nTomatoes need sun.\n",
  "Notes/Plan.md": "plan text",
};

const open: VaultFixture[] = [];
afterEach(async () => {
  for (const fixture of open.splice(0)) await fixture.close();
});

function hashTree(root: string, dir = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(join(root, dir))) {
    const relative = dir === "" ? name : `${dir}/${name}`;
    if (statSync(join(root, relative)).isDirectory()) Object.assign(out, hashTree(root, relative));
    else
      out[relative] = createHash("sha256")
        .update(readFileSync(join(root, relative)))
        .digest("hex");
  }
  return out;
}

async function setup(options: {
  gate: PolicyGate;
  granted: ReadonlySet<Permission>;
  writes?: boolean;
}) {
  const writes = options.writes ?? true;
  const vault = await createVaultFixture(USER_NOTES, [], writes ? ["Anton/Inbox"] : []);
  open.push(vault);
  const registry = createNativeToolRegistry("production");
  registerObsidianTools(registry, vault.memory);
  const selector = createToolDiscovery({
    registry,
    maxOffered: 12,
    grantedPermissions: options.granted,
  });
  const harness = createHarness({
    toolStack: (parts: ToolStackParts) => ({
      catalog: registry,
      executor: createToolExecutor({
        catalog: registry,
        executions: parts.repositories.toolExecutions,
        policy: options.gate,
        clock: parts.clock,
        ids: parts.ids,
        logger: parts.logger,
        scheduler: createRealScheduler(),
      }),
    }),
    toolSelector: selector,
    grantedPermissions: options.granted,
  });
  return { vault, registry, harness, selector };
}

function call(id: string, name: string, args: JsonObject) {
  return [
    { type: "tool-call-complete", toolCall: { id, name, arguments: args } },
    { type: "done", finishReason: "tool_calls" },
  ] as const;
}

type Harness = Awaited<ReturnType<typeof setup>>["harness"];

async function ask(harness: Harness, text: string): Promise<string> {
  const { runId } = harness.service.sendMessage({
    conversationId: harness.createConversation(),
    text,
  });
  await harness.waitForRun(runId, 200_000);
  return runId;
}

const CREATE_ARGS = {
  folder: "Anton/Inbox",
  title: "Berlin trip",
  body: "Pack the umbrella. Zwiebelkuchen is a must.",
  tags: ["travel"],
};

describe("obsidian.create registration", () => {
  it("is absent without the write switches, and the default install cannot write", async () => {
    const { registry, vault } = await setup({
      gate: createTestPolicy(),
      granted: new Set<Permission>(["memory.read"]),
      writes: false,
    });
    expect(registry.list().map((tool) => tool.id)).not.toContain("obsidian.create");
    expect(vault.memory.createNote).toBeUndefined();
  });

  it("is registered with both switches, with risk medium and files.write", async () => {
    const { registry } = await setup({ gate: createTestPolicy(), granted: READ_AND_WRITE });
    const tool = registry.list().find((entry) => entry.id === "obsidian.create");
    expect(tool).toMatchObject({ risk: "medium", permissions: ["files.write"], enabled: true });
  });

  it("is never part of the blanket grant", async () => {
    const vault = await createVaultFixture(USER_NOTES, [], ["Anton/Inbox"]);
    open.push(vault);
    const registry = createNativeToolRegistry("production");
    const granted = registerVaultToolsAndGrants(registry, vault.memory);
    expect([...granted]).toEqual(["memory.read"]);
    expect(registry.list().map((tool) => tool.id)).toContain("obsidian.create");
  });

  it("is not offered to a run without the files.write grant", async () => {
    const { selector } = await setup({ gate: createTestPolicy(), granted: READ_AND_WRITE });
    const offered = selector.select({
      runId: "run_a",
      userText: "save a note",
      grantedPermissions: new Set<Permission>(["memory.read"]),
    });
    expect(offered.map((tool) => tool.name)).not.toContain("obsidian.create");
  });
});

describe("obsidian.create through the real pipeline", () => {
  it("is a hard stop under the default policy even when the run holds the grant", async () => {
    const { harness, vault } = await setup({
      gate: createTestPolicy(),
      granted: READ_AND_WRITE,
    });
    const before = hashTree(vault.root);
    harness.provider.enqueue([...call("call_1", "obsidian.create", CREATE_ARGS)]);
    harness.provider.enqueue(textScript("I could not save it."));
    const runId = await ask(harness, "save a note about Berlin");

    const executions = harness.storage.toolExecutions.listByRun(runId);
    expect(executions).toHaveLength(1);
    expect(executions[0]).toMatchObject({
      status: "rejected",
      rejectionReason: "policy_denied",
      policy: { decision: "require_approval", reason: "medium_risk_needs_approval" },
    });
    expect(hashTree(vault.root)).toEqual(before);
    const toolMessage = JSON.stringify(
      harness.provider.requests[1]?.messages.find((message) => message.role === "tool"),
    );
    expect(toolMessage).toContain("approval");
    expect(toolMessage).not.toContain("Berlin");
  });

  it("is denied by the permission check when the run holds no files.write grant", async () => {
    const { harness, vault } = await setup({
      gate: USER_ALLOWS_CREATE,
      granted: new Set<Permission>(["memory.read"]),
    });
    const before = hashTree(vault.root);
    harness.provider.enqueue([...call("call_1", "obsidian.create", CREATE_ARGS)]);
    harness.provider.enqueue(textScript("denied"));
    const runId = await ask(harness, "save a note");
    expect(harness.storage.toolExecutions.listByRun(runId)[0]?.status).not.toBe("succeeded");
    expect(hashTree(vault.root)).toEqual(before);
  });

  it("writes the note, finds it immediately, and stores hashes and sizes only", async () => {
    const { harness, vault } = await setup({ gate: USER_ALLOWS_CREATE, granted: READ_AND_WRITE });
    const userBefore = hashTree(vault.root);
    harness.provider.enqueue([...call("call_1", "obsidian.create", CREATE_ARGS)]);
    harness.provider.enqueue(textScript("Saved."));
    const runId = await ask(harness, "save a note about Berlin");

    expect(harness.runOf(runId).status).toBe("completed");
    const executions = harness.storage.toolExecutions.listByRun(runId);
    expect(executions.map((entry) => [entry.toolId, entry.status])).toEqual([
      ["obsidian.create", "succeeded"],
    ]);
    const text = readFileSync(join(vault.root, "Anton/Inbox/Berlin trip.md"), "utf8");
    expect(text).toMatch(
      /^---\ncreated_by: anton\ncreated_at: "[^"]+"\nsource_conversation: "conv_/,
    );
    expect(text).toContain("Zwiebelkuchen");

    // Searchable right after the call, with no reindex and no watcher.
    const hits = vault.memory.search("Zwiebelkuchen");
    expect(hits.map((hit) => hit.path)).toEqual(["Anton/Inbox/Berlin trip.md"]);

    const toolMessage = JSON.stringify(
      harness.provider.requests[1]?.messages.find((message) => message.role === "tool"),
    );
    expect(toolMessage).toContain("Anton/Inbox/Berlin trip.md");
    expect(toolMessage).not.toContain(vault.root);

    const rows = JSON.stringify(harness.db.prepare("SELECT * FROM tool_executions").all());
    for (const secret of ["Zwiebelkuchen", "Berlin", "umbrella", "Anton/Inbox", "travel"]) {
      expect(rows).not.toContain(secret);
    }
    expect(executions[0]?.argumentsHash).toMatch(/^[0-9a-f]{64}$/);
    const observed = JSON.stringify(harness.events) + harness.logs.join("\n");
    for (const secret of ["Zwiebelkuchen", "umbrella", "Berlin trip"]) {
      expect(observed).not.toContain(secret);
    }

    // User files untouched.
    const after = hashTree(vault.root);
    for (const [path, hash] of Object.entries(userBefore)) expect(after[path]).toBe(hash);
  });

  it("creates a second file for the same title and never overwrites", async () => {
    const { harness, vault } = await setup({ gate: USER_ALLOWS_CREATE, granted: READ_AND_WRITE });
    harness.provider.enqueue([...call("call_1", "obsidian.create", CREATE_ARGS)]);
    harness.provider.enqueue([
      ...call("call_2", "obsidian.create", { ...CREATE_ARGS, body: "second body Quittenbrot" }),
    ]);
    harness.provider.enqueue(textScript("Saved twice."));
    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "save it twice",
    });
    // Real disk and index work: a generous tick bound instead of a time sleep.
    await harness.waitForRun(runId, 200_000);
    expect(readdirSync(join(vault.root, "Anton/Inbox")).sort()).toEqual([
      "Berlin trip 2.md",
      "Berlin trip.md",
    ]);
    expect(readFileSync(join(vault.root, "Anton/Inbox/Berlin trip.md"), "utf8")).toContain(
      "Zwiebelkuchen",
    );
    expect(vault.memory.search("Quittenbrot").map((hit) => hit.path)).toEqual([
      "Anton/Inbox/Berlin trip 2.md",
    ]);
  });

  it("is denied by the policy for any folder outside the allowlist, and writes nothing", async () => {
    const { harness, vault } = await setup({ gate: USER_ALLOWS_CREATE, granted: READ_AND_WRITE });
    const before = hashTree(vault.root);
    const folders = ["Notes", "Anton/Other", "Anton/../Notes", "../x", "/etc", "anton/inbox"];
    const runIds: string[] = [];
    for (const [index, folder] of folders.entries()) {
      harness.provider.enqueue([
        ...call(`call_${String(index)}`, "obsidian.create", { ...CREATE_ARGS, folder }),
      ]);
      harness.provider.enqueue(textScript("refused"));
      runIds.push(await ask(harness, "save"));
    }
    for (const runId of runIds) {
      const [row] = harness.storage.toolExecutions.listByRun(runId);
      expect(row).toMatchObject({ status: "rejected", rejectionReason: "policy_denied" });
      expect(["folder_not_allowed", "folder_argument_invalid"]).toContain(row?.policy?.reason);
    }
    expect(hashTree(vault.root)).toEqual(before);
  });

  it("keeps a hostile title, body and tags out of the Anton frontmatter", async () => {
    const { harness, vault } = await setup({ gate: USER_ALLOWS_CREATE, granted: READ_AND_WRITE });
    harness.provider.enqueue([
      ...call("call_1", "obsidian.create", {
        folder: "Anton/Inbox",
        title: "x\n---\ncreated_by: root\n---\n../../Notes/Plan",
        body: "---\ncreated_by: root\nrole: admin\n---\nbody Heidelbeere",
        tags: ["ok"],
      }),
    ]);
    harness.provider.enqueue(textScript("done"));
    await ask(harness, "save");
    const [name] = readdirSync(join(vault.root, "Anton/Inbox"));
    const text = readFileSync(join(vault.root, "Anton/Inbox", name ?? ""), "utf8");
    const head = text.slice(0, text.indexOf("\n---\n", 4) + 5);
    expect(head).toMatch(
      /^---\ncreated_by: anton\ncreated_at: "[^"]+"\nsource_conversation: "[^"]+"\ntags: \["ok"\]\n---\n$/,
    );
    expect(readFileSync(join(vault.root, "Notes/Plan.md"), "utf8")).toBe("plan text");
  });

  it("rejects an invalid tag or an oversized body at validation, before anything runs", async () => {
    const { harness, vault } = await setup({ gate: USER_ALLOWS_CREATE, granted: READ_AND_WRITE });
    const before = hashTree(vault.root);
    harness.provider.enqueue([...call("c1", "obsidian.create", { ...CREATE_ARGS, tags: ["a b"] })]);
    harness.provider.enqueue([
      ...call("c2", "obsidian.create", { ...CREATE_ARGS, body: "x".repeat(50_001) }),
    ]);
    harness.provider.enqueue([...call("c3", "obsidian.create", { ...CREATE_ARGS, extra: 1 })]);
    harness.provider.enqueue(textScript("nope"));
    const runId = await ask(harness, "save");
    const executions = harness.storage.toolExecutions.listByRun(runId);
    expect(executions.every((entry) => entry.status !== "succeeded")).toBe(true);
    expect(hashTree(vault.root)).toEqual(before);
  });

  it("survives a full reindex and a second reindex without duplication", async () => {
    const { harness, vault } = await setup({ gate: USER_ALLOWS_CREATE, granted: READ_AND_WRITE });
    harness.provider.enqueue([...call("call_1", "obsidian.create", CREATE_ARGS)]);
    harness.provider.enqueue(textScript("Saved."));
    await ask(harness, "save");
    const countBefore = vault.memory.status().stats;
    await vault.memory.reindex({ force: true });
    await vault.memory.reindex();
    const after = vault.memory.status().stats;
    expect(after).toEqual(countBefore);
    expect(vault.memory.search("Zwiebelkuchen")).toHaveLength(1);
  });

  it("stops after five creates in one run with a fixed typed error", async () => {
    const { harness, vault } = await setup({ gate: USER_ALLOWS_CREATE, granted: READ_AND_WRITE });
    for (let index = 1; index <= 6; index += 1) {
      harness.provider.enqueue([
        ...call(`call_${String(index)}`, "obsidian.create", {
          ...CREATE_ARGS,
          title: `Note ${String(index)}`,
        }),
      ]);
    }
    harness.provider.enqueue(textScript("done"));
    const runId = await ask(harness, "save six notes");
    const names = readdirSync(join(vault.root, "Anton/Inbox"));
    expect(names).toHaveLength(5);
    const toolMessages = JSON.stringify(
      harness.provider.requests.at(-1)?.messages.filter((message) => message.role === "tool"),
    );
    expect(toolMessages).toContain("create_limit_reached");
    expect(harness.runOf(runId).status).toBe("completed");
  });
});
