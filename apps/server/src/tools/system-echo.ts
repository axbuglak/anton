import { defineTool } from "@anton/tool-registry";
import type { DefinedTool } from "@anton/tool-registry";
import { z } from "zod";

// Development only: native-tools.ts registers it outside production config and nowhere else.

export const SYSTEM_ECHO_TOOL_ID = "system.echo";
export const SYSTEM_ECHO_MAX_TEXT_LENGTH = 200;
const SYSTEM_ECHO_TIMEOUT_MS = 5_000;

/** A harmless tool for trying the agent loop without a real integration: it returns its input. */
export function createSystemEchoTool(): DefinedTool {
  return defineTool({
    id: SYSTEM_ECHO_TOOL_ID,
    description: "Returns the given text unchanged. Development only.",
    input: z.object({ text: z.string().max(SYSTEM_ECHO_MAX_TEXT_LENGTH) }).strict(),
    risk: "low",
    permissions: [],
    timeoutMs: SYSTEM_ECHO_TIMEOUT_MS,
    execute: (input) => Promise.resolve({ echoed: input.text }),
  });
}
