import type { Usage } from "@anton/domain";
import { MalformedResponseError } from "../../contracts/index.js";
import type {
  FinishReason,
  ModelStreamEvent,
  ToolCallCompleteEvent,
} from "../../contracts/index.js";
import { mapFinishReason } from "./finish-reason.js";
import { describeIssuePaths } from "./response-mapper.js";
import { chatCompletionChunkSchema } from "./stream-wire-schema.js";
import type { ChatCompletionChunk } from "./stream-wire-schema.js";
import { createToolCallAccumulator } from "./tool-call-accumulator.js";
import type { ToolNameTable } from "./tool-name-mapper.js";

const STREAM_END_MARKER = "[DONE]";

/**
 * Turns the data payload of each SSE message into canonical stream events. It is pure state over
 * its inputs and knows nothing about bytes or SSE framing, so the transport owns those.
 */
export interface StreamMapper {
  /** Maps one message payload. Ignored (returns nothing) once `[DONE]` has been seen. */
  accept(data: string): ModelStreamEvent[];
  readonly done: boolean;
  /** Called when the byte stream ends. Throws if `[DONE]` never arrived. */
  finish(): void;
}

/**
 * Gateway chunks are untrusted input: anything unexpected is a `MalformedResponseError` with a
 * fixed or path-only message that never includes chunk content.
 *
 * The shape of an error chunk is UNOBSERVED (ADR-0007), so it is not special-cased: a chunk that
 * fails the schema is malformed, whatever it was meant to say.
 */
export function createStreamMapper(table: ToolNameTable): StreamMapper {
  const toolCalls = createToolCallAccumulator(table);
  let finishReason: FinishReason | undefined;
  let pendingUsage: Usage | undefined;
  // Validated at the finish chunk but released only at [DONE]: a stream that fails before its end
  // must never have exposed a complete call that a consumer could already have acted on.
  let completedCalls: ToolCallCompleteEvent[] = [];
  let done = false;

  function complete(): ModelStreamEvent[] {
    if (finishReason === undefined) {
      throw new MalformedResponseError("Gateway stream ended without a finish reason");
    }
    if (toolCalls.hasCalls) {
      throw new MalformedResponseError("Gateway stream has tool calls after its finish reason");
    }
    done = true;
    const events: ModelStreamEvent[] = [...completedCalls];
    if (pendingUsage !== undefined) {
      events.push({ type: "usage", usage: pendingUsage });
    }
    events.push({ type: "done", finishReason });
    return events;
  }

  function mapChunk(chunk: ChatCompletionChunk): ModelStreamEvent[] {
    if (chunk.usage !== undefined && chunk.usage !== null) {
      // Held until [DONE]: a usage chunk may follow the finish chunk, and `done` must come last.
      // The cost header is absent on streams (ADR-0007), so costUsd is never set.
      pendingUsage = {
        inputTokens: chunk.usage.prompt_tokens,
        outputTokens: chunk.usage.completion_tokens,
      };
    }

    const [choice] = chunk.choices;
    if (choice === undefined) {
      return [];
    }
    const hasFinishReason = choice.finish_reason !== undefined && choice.finish_reason !== null;
    const text = choice.delta.content;
    const fragments = choice.delta.tool_calls ?? [];
    const hasText = text !== undefined && text !== null && text !== "";
    const hasContent = hasText || fragments.length > 0;
    // The first finish reason is final: a later one, or more content after it, would let a stream
    // change what the consumer already believes about how the turn ended.
    if (finishReason !== undefined && (hasFinishReason || hasContent)) {
      throw new MalformedResponseError("Gateway stream continues after its finish reason");
    }

    const events: ModelStreamEvent[] = hasText ? [{ type: "text-delta", text }] : [];
    events.push(...toolCalls.add(fragments));

    if (hasFinishReason) {
      finishReason = mapFinishReason(choice.finish_reason);
      completedCalls = completeToolCalls(finishReason);
    }
    return events;
  }

  /** Tool calls are only valid with the `tool_calls` finish reason, and that reason needs a call. */
  function completeToolCalls(reason: FinishReason): ToolCallCompleteEvent[] {
    if (reason !== "tool_calls") {
      if (toolCalls.hasCalls) {
        throw new MalformedResponseError(
          reason === "length"
            ? "Gateway stream was cut off in the middle of tool calls"
            : "Gateway stream has tool calls without the tool_calls finish reason",
        );
      }
      return [];
    }
    if (!toolCalls.hasCalls) {
      throw new MalformedResponseError("Gateway stream finished with tool_calls but has none");
    }
    return toolCalls.complete();
  }

  return {
    accept(data) {
      if (done) {
        return [];
      }
      if (data.trim() === STREAM_END_MARKER) {
        return complete();
      }
      return mapChunk(parseChunk(data));
    },
    get done() {
      return done;
    },
    finish() {
      if (!done) {
        throw new MalformedResponseError("Gateway stream ended without [DONE]");
      }
    },
  };
}

function parseChunk(data: string): ChatCompletionChunk {
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    // The parser's message can quote the payload, so it is dropped and not kept as a cause.
    throw new MalformedResponseError("Gateway stream chunk is not valid JSON");
  }
  const parsed = chatCompletionChunkSchema.safeParse(json);
  if (!parsed.success) {
    throw new MalformedResponseError(
      `Gateway stream chunk failed validation at: ${describeIssuePaths(parsed.error)}`,
    );
  }
  return parsed.data;
}
