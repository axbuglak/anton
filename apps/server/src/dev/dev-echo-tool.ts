import { defineTool } from "@anton/tool-registry";
import type { DefinedTool } from "@anton/tool-registry";
import { z } from "zod";

// DEV ONLY. Lives under src/dev, which the production build excludes (tsconfig.build.json).

export const DEV_ECHO_TOOL_ID = "dev.echo";
export const DEV_ECHO_MAX_TEXT_LENGTH = 200;
const DEV_ECHO_TIMEOUT_MS = 5_000;

/** A harmless tool for trying the agent loop without a real integration: it returns its input. */
export function createDevEchoTool(): DefinedTool {
  return defineTool({
    id: DEV_ECHO_TOOL_ID,
    description: "Returns the given text unchanged. Development only.",
    input: z.object({ text: z.string().max(DEV_ECHO_MAX_TEXT_LENGTH) }).strict(),
    risk: "low",
    permissions: [],
    timeoutMs: DEV_ECHO_TIMEOUT_MS,
    execute: (input) => Promise.resolve({ echoed: input.text }),
  });
}
