import { createRealScheduler, createToolExecutor } from "@anton/agent-runtime";
import { createTestPolicy } from "../policy/test-policy.test-support.js";
import type { ToolRegistry } from "@anton/tool-registry";
import { describe, expect, it } from "vitest";
import { textScript, useChatHarness } from "../application/chat-test-harness.js";
import type { ToolStackParts } from "../application/chat-test-harness.js";
import { createToolDiscovery } from "../application/tool-discovery.js";
import { createNativeToolRegistry } from "./native-tools.js";

// Real chat service, loop, pipeline, SQLite and the production tool registry. Only the model is
// scripted: it asks for the time like a real model would, then answers from the tool result.

const createHarness = useChatHarness();

function stackFor(registry: ToolRegistry, parts: ToolStackParts) {
  const executor = createToolExecutor({
    catalog: registry,
    executions: parts.repositories.toolExecutions,
    policy: createTestPolicy(),
    clock: parts.clock,
    ids: parts.ids,
    logger: parts.logger,
    scheduler: createRealScheduler(),
  });
  return { catalog: registry, executor };
}

function harnessFor(environment: "production") {
  const registry = createNativeToolRegistry(environment);
  const selector = createToolDiscovery({
    registry,
    maxOffered: 12,
    grantedPermissions: new Set(),
  });
  expect(registry.get("search_tools")).toBeDefined();
  return createHarness({
    toolStack: (parts) => stackFor(registry, parts),
    toolSelector: selector,
  });
}

describe("native tools in the chat service", () => {
  it("answers 'what time is it' from system.get_time through the real pipeline", async () => {
    const harness = harnessFor("production");
    harness.provider.enqueue([
      {
        type: "tool-call-complete",
        toolCall: { id: "call_1", name: "system.get_time", arguments: { timezone: "UTC" } },
      },
      { type: "done", finishReason: "tool_calls" },
    ]);
    harness.provider.enqueue(textScript("It is 03:04 UTC."));

    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "what time is it",
    });
    await harness.waitForRun(runId);

    const names = harness.provider.requests[0]?.tools?.map((tool) => tool.name);
    // search_tools is registered by the discovery wiring, but offered only when tools are hidden.
    expect(names).toEqual(["system.get_time"]);
    expect(harness.runOf(runId).status).toBe("completed");
    const toolMessage = harness.provider.requests[1]?.messages.find(
      (message) => message.role === "tool",
    );
    expect(JSON.stringify(toolMessage)).toContain("2026-01-02T03:04:05.000Z");
    expect(harness.eventsOf(runId).map((event) => event.type)).toContain("tool.completed");
  });

  it("registers system.echo only for the dev entry in a dev or test environment", () => {
    const ids = (registry: ReturnType<typeof createNativeToolRegistry>) =>
      registry.list().map((tool) => tool.id);

    // main.ts passes no options, whatever NODE_ENV defaults to.
    expect(ids(createNativeToolRegistry("production"))).toEqual(["system.get_time"]);
    expect(ids(createNativeToolRegistry("development"))).toEqual(["system.get_time"]);
    expect(ids(createNativeToolRegistry("production", { includeDevTools: true }))).toEqual([
      "system.get_time",
    ]);
    expect(ids(createNativeToolRegistry("development", { includeDevTools: true }))).toContain(
      "system.echo",
    );
  });
});
