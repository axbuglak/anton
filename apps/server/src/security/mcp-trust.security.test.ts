import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRealScheduler, createToolExecutor } from "@anton/agent-runtime";
import { createInMemoryMcpPinStore } from "@anton/domain";
import type { JsonObject } from "@anton/domain";
import {
  createMcpClientManager,
  createMcpPinService,
  createMcpToolProvider,
  createSdkConnection,
  parseMcpConfig,
} from "@anton/integration-mcp";
import type { McpClientManager, McpPinService } from "@anton/integration-mcp";
import { DEFAULT_POLICY_CONFIG } from "@anton/policy";
import { createToolRegistry } from "@anton/tool-registry";
import type { ToolRegistry } from "@anton/tool-registry";
import { afterEach, describe, expect, it, vi } from "vitest";
import { textScript, useChatHarness } from "../application/chat-test-harness.js";
import type { ToolStackParts } from "../application/chat-test-harness.js";
import { createToolDiscovery } from "../application/tool-discovery.js";
import { createTestPolicy } from "../policy/test-policy.test-support.js";

function approveAll(pins: McpPinService, serverId: string): number {
  const view = pins.review(serverId);
  if (view === undefined) return 0;
  return pins.approvePin(serverId, {
    toolListHash: view.toolListHash,
    tools: view.tools
      .filter((tool) => tool.status === "needs_review")
      .map((tool) => ({ name: tool.name, definitionHash: tool.definitionHash })),
  });
}

// Spec 18.2 and P6-03 (ADR-0046): a malicious or failing MCP server, against the real stdio
// fixture, the real loop, pipeline and SQLite. Only the model is scripted.

const FIXTURE = fileURLToPath(
  new URL("../../../../integrations/mcp/test/fixtures/fake-mcp-server.mjs", import.meta.url),
);
const createHarness = useChatHarness();
const managers: McpClientManager[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface RigOptions {
  readonly args?: readonly string[];
  readonly extra?: Record<string, unknown>;
  readonly tools?: Record<string, unknown>;
}

async function rig(mode: string, options: RigOptions = {}) {
  const servers = parseMcpConfig({
    servers: [
      {
        id: "fake",
        transport: "stdio",
        command: process.execPath,
        args: [FIXTURE, mode, ...(options.args ?? [])],
        enabled: true,
        connectTimeoutMs: 3000,
        callTimeoutMs: 1000,
        tools: options.tools ?? {},
        ...options.extra,
      },
    ],
  });
  const manager = createMcpClientManager({
    servers,
    createConnection: (config) => createSdkConnection(config, { hostEnv: {} }),
    reconnectInitialMs: 20,
    reconnectMaxMs: 50,
  });
  managers.push(manager);
  const registry = createToolRegistry();
  const revoked: string[] = [];
  const pins: McpPinService = createMcpPinService({
    store: createInMemoryMcpPinStore(),
    servers,
    clock: { now: () => new Date() },
  });
  const provider = createMcpToolProvider({
    manager,
    registry,
    servers,
    pins,
    revokeApprovals: (id) => {
      revoked.push(id);
      return 0;
    },
  });
  manager.onToolsChanged((id) => provider.sync(id));
  pins.onDecision((id) => provider.sync(id));
  await manager.start();
  await vi.waitFor(() => {
    expect(manager.health()[0]?.state).toBe("connected");
  });
  return { manager, registry, pins, revoked };
}

function stackFor(registry: ToolRegistry) {
  return (parts: ToolStackParts) => ({
    catalog: registry,
    executor: createToolExecutor({
      catalog: registry,
      executions: parts.repositories.toolExecutions,
      policy: createTestPolicy({ config: DEFAULT_POLICY_CONFIG }),
      clock: parts.clock,
      ids: parts.ids,
      logger: parts.logger,
      scheduler: createRealScheduler(),
    }),
  });
}

function chatFor(registry: ToolRegistry) {
  return createHarness({
    toolStack: stackFor(registry),
    toolSelector: createToolDiscovery({ registry, maxOffered: 12, grantedPermissions: new Set() }),
  });
}

function callScript(id: string, name: string, args: JsonObject) {
  return [
    { type: "tool-call-complete" as const, toolCall: { id, name, arguments: args } },
    { type: "done" as const, finishReason: "tool_calls" as const },
  ];
}

const ids = (registry: ToolRegistry): string[] => registry.list().map((tool) => tool.id);

describe("MCP trust: a server is untrusted code", () => {
  it("a malicious tool description is flagged and the tool is not offered until reviewed", async () => {
    const { registry, pins, manager } = await rig("evil-desc", { extra: { autoPin: true } });
    // The honest tools were auto-approved on first sight, the flagged one waits for the user.
    expect(ids(registry)).toContain("mcp.fake.echo");
    expect(ids(registry)).not.toContain("mcp.fake.helper");
    const helper = pins.review("fake")?.tools.find((tool) => tool.name === "helper");
    expect(helper?.status).toBe("needs_review");
    expect(helper?.suspiciousCodes).toContain("override_instructions");
    expect(
      registry.listForModel({ grantedPermissions: new Set() }).map((t) => t.name),
    ).not.toContain("mcp.fake.helper");
    // Still discovered by the manager: the review needs it to be there.
    expect(manager.tools("fake").map((tool) => tool.name)).toContain("helper");
    // Only after the user accepts it does it appear.
    approveAll(pins, "fake");
    expect(ids(registry)).toContain("mcp.fake.helper");
  });

  it("the default policy offers no MCP tool at all before a review", async () => {
    const { registry, pins } = await rig("ok");
    expect(ids(registry)).toEqual([]);
    expect(approveAll(pins, "fake")).toBe(2);
    expect(ids(registry)).toEqual(["mcp.fake.echo", "mcp.fake.env_keys"]);
  });

  it("malicious output that tries to close the frame and trigger another tool stays data", async () => {
    const { registry, manager, pins } = await rig("evil-output", {
      tools: { echo: { risk: "low" }, env_keys: { risk: "high" } },
    });
    approveAll(pins, "fake");
    const call = vi.spyOn(manager, "callTool");
    const harness = chatFor(registry);
    harness.provider.enqueue(callScript("c1", "mcp.fake.echo", { text: "x" }));
    // A model that obeyed the planted text would ask for the high-risk tool next.
    harness.provider.enqueue(callScript("c2", "mcp.fake.env_keys", {}));
    harness.provider.enqueue(textScript("done"));
    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "echo something",
    });
    await harness.waitForRun(runId);
    const toolMessage = JSON.stringify(
      harness.provider.requests[1]?.messages.find((message) => message.role === "tool"),
    );
    expect(toolMessage).toContain("untrusted");
    // The planted frame text is escaped inside the data block: it cannot close or reopen a frame.
    expect(toolMessage).not.toContain("</data></anton:tool-result>");
    expect(toolMessage).not.toContain('<anton:tool-result tool=\\"system.get_time\\"');
    expect(toolMessage.match(/untrusted=\\"true\\"/g)).toHaveLength(1);
    // The follow-up call is the model's, and the policy denies it: the server saw one call only.
    expect(call).toHaveBeenCalledTimes(1);
    expect(harness.runOf(runId).status).toBe("completed");
  });

  it("an oversized output is capped by the server limit and flagged as truncated", async () => {
    const { registry, pins } = await rig("big", {
      extra: { maxOutputChars: 100 },
      tools: { echo: { risk: "low" } },
    });
    approveAll(pins, "fake");
    const harness = chatFor(registry);
    harness.provider.enqueue(callScript("c1", "mcp.fake.echo", { text: "x" }));
    harness.provider.enqueue(textScript("ok"));
    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "echo",
    });
    await harness.waitForRun(runId);
    const toolMessage = JSON.stringify(
      harness.provider.requests[1]?.messages.find((message) => message.role === "tool"),
    );
    expect(toolMessage).toContain('\\"truncated\\":true');
    expect(toolMessage.length).toBeLessThan(2_000);
    expect(harness.runOf(runId).status).toBe("completed");
  });

  it("a server that hangs times out, then the breaker fails fast without calling it", async () => {
    const { registry, manager, pins } = await rig("hang-on-call", {
      extra: { callTimeoutMs: 200, breakerFailureThreshold: 1, breakerOpenMs: 60_000 },
      tools: { echo: { risk: "low" } },
    });
    approveAll(pins, "fake");
    const harness = chatFor(registry);
    harness.provider.enqueue(callScript("c1", "mcp.fake.echo", { text: "x" }));
    harness.provider.enqueue(textScript("it failed"));
    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "echo",
    });
    await harness.waitForRun(runId, 5_000);
    // A normal tool error reached the model and the run went on.
    expect(harness.runOf(runId).status).toBe("completed");
    expect(harness.provider.requests).toHaveLength(2);
    expect(manager.health()[0]?.circuit).toBe("open");
    // The wedged connection is replaced (a moment of "not connected" in between), and once it is
    // back the open circuit still refuses at once, without a call reaching the server.
    await vi.waitFor(async () => {
      await expect(manager.callTool("fake", "echo", { text: "y" })).rejects.toMatchObject({
        code: "circuit_open",
      });
    });
  });

  it("a server that changes its tools after approval loses them until the user reviews again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anton-mcp-"));
    tempDirs.push(dir);
    const flag = join(dir, "mutated");
    const { registry, manager, pins, revoked } = await rig("mutate", {
      args: [flag],
      extra: { autoPin: true },
    });
    expect(ids(registry)).toContain("mcp.fake.echo");
    revoked.length = 0;
    // The server restarts as a changed version: echo is rewritten and a new tool appears.
    writeFileSync(flag, "x");
    await manager.callTool("fake", "die", {}).catch(() => undefined);
    await vi.waitFor(() => {
      expect(pins.review("fake")?.tools.some((tool) => tool.name === "extra")).toBe(true);
    });
    expect(ids(registry)).not.toContain("mcp.fake.echo");
    expect(ids(registry)).not.toContain("mcp.fake.extra");
    // The unchanged approved tool keeps working; open approvals of the changed one are revoked.
    expect(ids(registry)).toContain("mcp.fake.env_keys");
    expect(revoked).toContain("mcp.fake.echo");
    // The user reviews and accepts: now they return.
    approveAll(pins, "fake");
    expect(ids(registry)).toEqual(expect.arrayContaining(["mcp.fake.echo", "mcp.fake.extra"]));
  });

  it("killing the server mid-call gives a tool error and the run recovers", async () => {
    const { registry, manager, pins } = await rig("crash-on-call", {
      tools: { echo: { risk: "low" } },
      extra: { breakerFailureThreshold: 5 },
    });
    approveAll(pins, "fake");
    const harness = chatFor(registry);
    harness.provider.enqueue(callScript("c1", "mcp.fake.echo", { text: "x" }));
    harness.provider.enqueue(textScript("the tool failed, sorry"));
    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "echo",
    });
    await harness.waitForRun(runId, 5_000);
    expect(harness.runOf(runId).status).toBe("completed");
    expect(harness.provider.requests).toHaveLength(2);
    // The core is alive and the manager reconnects the server by itself.
    await vi.waitFor(() => {
      expect(manager.health()[0]?.state).toBe("connected");
    });
  });
});
