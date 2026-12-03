import { createToolContext, createToolRegistry } from "@anton/tool-registry";
import { describe, expect, it } from "vitest";
import { DEV_ECHO_MAX_TEXT_LENGTH, DEV_ECHO_TOOL_ID, createDevEchoTool } from "./dev-echo-tool.js";

const NOOP = () => undefined;

function contextFor(tool: ReturnType<typeof createDevEchoTool>) {
  return {
    tool,
    context: createToolContext({
      runId: "run_1",
      conversationId: "conv_1",
      signal: new AbortController().signal,
      logger: { debug: NOOP, info: NOOP, warn: NOOP, error: NOOP },
      clock: { now: () => new Date(0) },
    }),
  };
}

describe("dev.echo", () => {
  it("is low risk and needs no permission", () => {
    const { metadata } = createDevEchoTool();

    expect(metadata.id).toBe(DEV_ECHO_TOOL_ID);
    expect(metadata.risk).toBe("low");
    expect(metadata.permissions).toEqual([]);
  });

  it("returns its text", async () => {
    const { tool, context } = contextFor(createDevEchoTool());
    const parsed = tool.implementation.parseInput({ text: "hello" });
    if (!parsed.ok) throw new Error("input should be valid");

    await expect(tool.implementation.execute(parsed.value, context)).resolves.toEqual({
      echoed: "hello",
    });
  });

  it("rejects too long text and unknown fields", () => {
    const { implementation } = createDevEchoTool();

    expect(implementation.parseInput({ text: "x".repeat(DEV_ECHO_MAX_TEXT_LENGTH + 1) }).ok).toBe(
      false,
    );
    expect(implementation.parseInput({ text: "hi", extra: 1 }).ok).toBe(false);
    expect(implementation.parseInput({}).ok).toBe(false);
  });

  it("registers and is offered to the model without any permission", () => {
    const registry = createToolRegistry();
    registry.register(createDevEchoTool());

    expect(
      registry.listForModel({ grantedPermissions: new Set() }).map((tool) => tool.name),
    ).toEqual([DEV_ECHO_TOOL_ID]);
  });
});
