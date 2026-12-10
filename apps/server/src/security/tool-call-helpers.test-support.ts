import type { JsonValue } from "@anton/domain";
import type { ToolRegistry } from "@anton/tool-registry";

// Calls a registered tool the way the executor does after validation: parse, then execute with a
// frozen context. Used where a test attacks the TOOL (and the vault behind it) directly. The
// pipeline-level attacks go through the full loop instead.

export type DirectToolResult =
  { readonly kind: "invalid_arguments" } | { readonly kind: "result"; readonly value: JsonValue };

export async function callToolDirectly(
  registry: ToolRegistry,
  toolId: string,
  raw: unknown,
): Promise<DirectToolResult> {
  const resolved = registry.resolve(toolId);
  if (resolved === undefined) throw new Error(`tool ${toolId} is not registered`);
  const parsed = resolved.implementation.parseInput(raw);
  if (!parsed.ok) return { kind: "invalid_arguments" };
  const value = await resolved.implementation.execute(parsed.value, {
    runId: "run_securitytest",
    conversationId: "conv_securitytest",
    signal: new AbortController().signal,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    clock: { now: () => new Date("2026-12-09T10:00:00.000Z") },
  });
  return { kind: "result", value };
}
