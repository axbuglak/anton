import type { Message, ToolCall } from "@anton/domain";
import { FakeProvider } from "@anton/model-providers";
import type {
  FakeScript,
  GenerateOptions,
  ModelCapabilities,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from "@anton/model-providers";

import { SYSTEM_ECHO_TOOL_ID } from "../tools/system-echo.js";

// DEV ONLY. Lives under src/dev, which the production build excludes (tsconfig.build.json).

export const ECHO_COMMAND = "/echo ";
export const LOOP_COMMAND = "/loop";
export const AFTER_TOOL_ANSWER = "The tool returned a result.";
const LOOP_ECHO_TEXT = "loop";
const TOOL_CALL_DELAY_MS = 100;

const CHUNK_DELAY_MS = 400;
const ANSWER_CHUNKS = [
  "This is ",
  "a scripted ",
  "answer from ",
  "the dev-only ",
  "fake model. ",
  "It streams ",
  "slowly so ",
  "you can cancel it.",
] as const;

/** A fixed multi-chunk answer with a pause before each chunk, so a cancel can land mid-stream. */
export function buildDevScript(chunkDelayMs: number = CHUNK_DELAY_MS): FakeScript {
  const steps: FakeScript[number][] = [];
  for (const text of ANSWER_CHUNKS) {
    steps.push({ type: "delay", ms: chunkDelayMs }, { type: "text-delta", text });
  }
  steps.push(
    { type: "usage", usage: { inputTokens: 1, outputTokens: ANSWER_CHUNKS.length } },
    { type: "done", finishReason: "stop" },
  );
  return steps;
}

/** The model asks for one `system.echo` call and ends the turn with `tool_calls`. */
export function buildToolCallScript(toolCall: ToolCall): FakeScript {
  return [
    { type: "delay", ms: TOOL_CALL_DELAY_MS },
    { type: "tool-call-complete", toolCall },
    { type: "done", finishReason: "tool_calls" },
  ];
}

/** A short text answer that quotes nothing from the tool result. */
export function buildAfterToolScript(): FakeScript {
  return [
    { type: "delay", ms: TOOL_CALL_DELAY_MS },
    { type: "text-delta", text: AFTER_TOOL_ANSWER },
    { type: "done", finishReason: "stop" },
  ];
}

function lastUserText(messages: readonly Message[]): string {
  const user = messages.findLast((message) => message.role === "user");
  if (user === undefined) {
    return "";
  }
  return user.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function offersEchoTool(request: ModelRequest): boolean {
  return request.tools?.some((tool) => tool.name === SYSTEM_ECHO_TOOL_ID) === true;
}

/**
 * Picks the script for one request. Without the echo tool in the request nothing special
 * happens, so the P2 behaviour stays the default. `/echo <text>` asks for one tool call,
 * `/loop` asks for one in every round (it shows the loop limit), and after a tool result the
 * model answers once, unless the user asked for `/loop`.
 */
function selectScript(
  request: ModelRequest,
  defaultScript: FakeScript,
  nextCallId: () => string,
): FakeScript {
  if (!offersEchoTool(request)) {
    return defaultScript;
  }
  const userText = lastUserText(request.messages);
  const looping = userText.startsWith(LOOP_COMMAND);
  const afterToolResult = request.messages.at(-1)?.role === "tool";
  if (afterToolResult && !looping) {
    return buildAfterToolScript();
  }
  if (looping) {
    return buildToolCallScript({
      id: nextCallId(),
      name: SYSTEM_ECHO_TOOL_ID,
      arguments: { text: LOOP_ECHO_TEXT },
    });
  }
  if (userText.startsWith(ECHO_COMMAND)) {
    const text = userText.slice(ECHO_COMMAND.length);
    return buildToolCallScript({
      id: nextCallId(),
      name: SYSTEM_ECHO_TOOL_ID,
      arguments: { text },
    });
  }
  return defaultScript;
}

/**
 * Decorator over `FakeProvider`: that fake plays each script once, but a dev server answers any
 * number of requests, so every request gets a fresh script chosen from the request.
 */
export function createScriptedFakeProvider(script: FakeScript = buildDevScript()): ModelProvider {
  const fake = new FakeProvider({ id: "dev-fake" });
  let callCounter = 0;
  const nextCallId = (): string => `dev_call_${String((callCounter += 1))}`;
  return {
    id: fake.id,
    getCapabilities: (): Promise<ModelCapabilities> => fake.getCapabilities(),
    generate: (request: ModelRequest, options?: GenerateOptions): Promise<ModelResponse> =>
      fake.enqueue(selectScript(request, script, nextCallId)).generate(request, options),
    stream: (request: ModelRequest, options?: GenerateOptions): AsyncIterable<ModelStreamEvent> =>
      fake.enqueue(selectScript(request, script, nextCallId)).stream(request, options),
  };
}
