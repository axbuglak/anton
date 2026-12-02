import type { Usage } from "@anton/domain";
import { MalformedResponseError } from "../../contracts/index.js";
import type { FinishReason, ModelStreamEvent } from "../../contracts/index.js";
import { TEXT_FINISH_REASONS, describeIssuePaths } from "./response-mapper.js";
import { chatCompletionChunkSchema } from "./stream-wire-schema.js";
import type { ChatCompletionChunk } from "./stream-wire-schema.js";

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
export function createStreamMapper(): StreamMapper {
  let finishReason: FinishReason | undefined;
  let pendingUsage: Usage | undefined;
  let done = false;

  function complete(): ModelStreamEvent[] {
    if (finishReason === undefined) {
      throw new MalformedResponseError("Gateway stream ended without a finish reason");
    }
    done = true;
    const events: ModelStreamEvent[] = [];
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
    if (choice.delta.tool_calls !== undefined && choice.delta.tool_calls !== null) {
      if (choice.delta.tool_calls.length > 0) {
        throw new MalformedResponseError("Gateway stream has tool calls that were not requested");
      }
    }
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      finishReason = parseFinishReason(choice.finish_reason);
    }

    const text = choice.delta.content;
    return text === undefined || text === null || text === "" ? [] : [{ type: "text-delta", text }];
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

function parseFinishReason(reason: string): FinishReason {
  const finishReason = TEXT_FINISH_REASONS.get(reason);
  if (finishReason === undefined) {
    throw new MalformedResponseError("Gateway stream has an unsupported finish reason");
  }
  return finishReason;
}
