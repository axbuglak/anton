import type { Message } from "@anton/domain";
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

// DEV ONLY (src/dev is excluded from the production build). The scripted model of the restart
// recovery drill (P10-03, infrastructure/scripts/recovery-drill.mjs): it picks a script from the
// last user message, so the drill can pause a run on an approval and stall another mid-answer.

export const DRILL_APPROVE_COMMAND = "/approve";
export const DRILL_STALL_COMMAND = "/stall";
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SCHEDULE_TOOL_ID = "schedule.create";

function lastUserText(messages: readonly Message[]): string {
  const user = messages.findLast((message) => message.role === "user");
  return user?.content.map((part) => (part.type === "text" ? part.text : "")).join("") ?? "";
}

/** Exported for the test: the script for one request. */
export function selectDrillScript(request: ModelRequest, now: () => number): FakeScript {
  if (request.messages.at(-1)?.role === "tool") {
    return [
      { type: "text-delta", text: "The tool returned a result." },
      { type: "done", finishReason: "stop" },
    ];
  }
  const text = lastUserText(request.messages);
  if (text.startsWith(DRILL_STALL_COMMAND)) {
    return [{ type: "text-delta", text: "Working on it" }, { type: "stall" }];
  }
  if (text.startsWith(DRILL_APPROVE_COMMAND)) {
    return [
      {
        type: "tool-call-complete",
        toolCall: {
          id: "drill_call_1",
          name: SCHEDULE_TOOL_ID,
          arguments: {
            type: "once",
            runAt: new Date(now() + ONE_DAY_MS).toISOString(),
            timezone: "UTC",
            message: "drill reminder",
          },
        },
      },
      { type: "done", finishReason: "tool_calls" },
    ];
  }
  return [
    { type: "text-delta", text: "Drill answer." },
    { type: "done", finishReason: "stop" },
  ];
}

export function createDrillProvider(now: () => number = Date.now): ModelProvider {
  const fake = new FakeProvider({ id: "drill-fake" });
  return {
    id: fake.id,
    getCapabilities: (): Promise<ModelCapabilities> => fake.getCapabilities(),
    generate: (request: ModelRequest, options?: GenerateOptions): Promise<ModelResponse> =>
      fake.enqueue(selectDrillScript(request, now)).generate(request, options),
    stream: (request: ModelRequest, options?: GenerateOptions): AsyncIterable<ModelStreamEvent> =>
      fake.enqueue(selectDrillScript(request, now)).stream(request, options),
  };
}
