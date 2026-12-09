import { createToolDiscovery } from "./tool-discovery.js";
import { createRealScheduler, createToolExecutor } from "@anton/agent-runtime";
import { createTestPolicy } from "../policy/test-policy.test-support.js";
import type { ToolSelectionQuery, ToolSelector } from "@anton/agent-runtime";
import type { ToolCall } from "@anton/domain";
import type { FakeScript } from "@anton/model-providers";
import { createToolRegistry, defineTool } from "@anton/tool-registry";
import type { ModelFacingTool, ToolRegistry } from "@anton/tool-registry";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { textScript, useChatHarness } from "./chat-test-harness.js";
import type { ChatHarness, ToolStackParts } from "./chat-test-harness.js";

// Real chat service, loop, executor and registry. It checks that the tools sized in prepareRun
// are the tools of round 1, and that the production-style empty registry still sends none.

const TEST_TIMEOUT_MS = 10_000;
const USER_TEXT = "SENTINEL-what is on my calendar";
const NO_PERMISSIONS = new Set<never>();

const createHarness = useChatHarness();

function echoTool(id: string) {
  return defineTool({
    id,
    description: `Echo tool ${id}.`,
    input: z.strictObject({ text: z.string() }),
    timeoutMs: 5_000,
    permissions: [],
    risk: "low",
    execute: (input) => Promise.resolve({ echoed: input.text }),
  });
}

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

function toolCallScript(toolCall: ToolCall): FakeScript {
  return [
    { type: "tool-call-complete", toolCall },
    { type: "usage", usage: { inputTokens: 10, outputTokens: 4 } },
    { type: "done", finishReason: "tool_calls" },
  ];
}

async function sendAndWait(harness: ChatHarness, text: string) {
  const { runId } = harness.service.sendMessage({
    conversationId: harness.createConversation(),
    text,
  });
  await harness.waitForRun(runId);
  return runId;
}

describe("tool selection in the chat service", { timeout: TEST_TIMEOUT_MS }, () => {
  it("sizes the first request with the same selection round 1 sends", async () => {
    const queries: ToolSelectionQuery[] = [];
    const registry = createToolRegistry();
    registry.register(echoTool("test.echo"));
    const offered: ModelFacingTool[] = [
      ...registry.listForModel({ grantedPermissions: NO_PERMISSIONS }),
    ];
    const selector: ToolSelector = {
      select: (query) => {
        queries.push(query);
        return offered;
      },
      endRun: () => undefined,
    };
    const harness = createHarness({
      toolStack: (parts) => stackFor(registry, parts),
      toolSelector: selector,
    });
    harness.provider.enqueue(textScript("done"));

    const runId = await sendAndWait(harness, USER_TEXT);

    // One query from prepareRun, one from round 1: same run, same text.
    expect(queries).toHaveLength(2);
    expect(queries[0]).toMatchObject({ runId, userText: USER_TEXT });
    expect(queries[1]).toMatchObject({ runId, userText: USER_TEXT });
    expect(harness.provider.requests[0]?.tools?.map((tool) => tool.name)).toEqual(["test.echo"]);
  });

  it("offers a tool that search_tools found in the next round", async () => {
    const registry = createToolRegistry();
    for (const id of ["a.one", "b.two", "calendar.lookup"]) registry.register(echoTool(id));
    const selector = createToolDiscovery({
      registry,
      maxOffered: 2,
      grantedPermissions: NO_PERMISSIONS,
    });
    const harness = createHarness({
      toolStack: (parts) => stackFor(registry, parts),
      toolSelector: selector,
    });
    harness.provider.enqueue(
      toolCallScript({
        id: "call_1",
        name: "search_tools",
        arguments: { query: "calendar lookup" },
      }),
    );
    harness.provider.enqueue(textScript("found it"));

    await sendAndWait(harness, "hello");

    const names = (index: number) =>
      harness.provider.requests[index]?.tools?.map((tool) => tool.name);
    expect(names(0)).toContain("search_tools");
    expect(names(0)).not.toContain("calendar.lookup");
    expect(names(1)).toContain("calendar.lookup");
  });

  it("sends no `tools` key with the production-style empty registry", async () => {
    const registry = createToolRegistry();
    const selector = createToolDiscovery({
      registry,
      maxOffered: 12,
      grantedPermissions: NO_PERMISSIONS,
    });
    const harness = createHarness({
      toolStack: (parts) => stackFor(registry, parts),
      toolSelector: selector,
    });
    harness.provider.enqueue(textScript("plain"));

    await sendAndWait(harness, "hello");

    expect(harness.provider.requests).toHaveLength(1);
    expect(harness.provider.requests[0]).not.toHaveProperty("tools");
  });

  it("logs ids only for the offered tools", async () => {
    const registry = createToolRegistry();
    registry.register(echoTool("test.echo"));
    const harness = createHarness({
      toolStack: (parts) => stackFor(registry, parts),
      toolSelector: createToolDiscovery({
        registry,
        maxOffered: 12,
        grantedPermissions: NO_PERMISSIONS,
      }),
    });
    harness.provider.enqueue(textScript("done"));

    await sendAndWait(harness, USER_TEXT);

    expect(harness.logs.join("\n")).not.toContain(USER_TEXT);
  });
});
