import type { ModelTurnResult } from "@anton/agent-runtime";
import { EventBusError } from "@anton/domain";
import type { ToolCall, Usage } from "@anton/domain";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "@anton/model-providers";
import { MAX_ASSISTANT_TEXT_LENGTH, safeRunError } from "@anton/shared";
import type { Logger } from "../logging/logger.js";
import { describeError } from "./log-fields.js";
import { toRunError } from "./map-provider-error.js";
import type { RunPublisher } from "./run-event-publisher.js";

export interface ConsumeStreamArgs {
  readonly provider: ModelProvider;
  readonly request: ModelRequest;
  readonly signal: AbortSignal;
  readonly requestId: string;
  readonly publisher: RunPublisher;
  /** The streaming assistant message this call writes into. */
  readonly messageId: string;
  readonly logger: Logger;
  /** Written as text arrives, so the caller still has the partial answer if this rejects. */
  readonly accumulator: { text: string };
}

/** One response asking for more calls than this is treated as malformed, not executed. */
export const MAX_TOOL_CALLS_PER_TURN = 32;

const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;

// Same shape as the user text validator: a surrogate unit without its partner.
const LONE_SURROGATES = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const ABORTED = Symbol("aborted");

/**
 * One streamed model call (the `ModelTurn` of the agent loop). Publishes a delta per text chunk,
 * accumulates the text and collects tool calls. Resolves with how it ended (answer, tool_calls,
 * failed, cancelled) and never throws for provider failures. Tool calls are acted on only when the
 * stream finishes with `tool_calls` (ADR-0010); with `stop` or `length` they are ignored. An
 * `EventBusError` from the publisher is not a provider failure: it rejects, and the caller decides.
 *
 * Each read races the abort signal, so a provider that ignores the signal or never yields cannot
 * hold the run: the iterator is then closed in the background and the run ends as cancelled.
 */
export async function consumeStream(args: ConsumeStreamArgs): Promise<ModelTurnResult> {
  const { provider, request, signal, requestId, publisher, messageId, logger, accumulator } = args;
  let usage: Usage | null = null;
  const toolCalls: ToolCall[] = [];
  // True once anything reached the client or the model started a call: a retry would repeat it.
  let producedOutput = false;
  // A high surrogate at the end of a chunk waits here for its low surrogate in the next chunk.
  let carriedHighSurrogate = "";

  const cancelled = (): ModelTurnResult => ({ kind: "cancelled", text: accumulator.text });
  const failed = (error: unknown): ModelTurnResult =>
    signal.aborted
      ? cancelled()
      : {
          kind: "failed",
          text: accumulator.text,
          error: toRunError(error),
          producedOutput,
          usage,
        };

  const abort = whenAborted(signal);
  let iterator: AsyncIterator<ModelStreamEvent> | undefined;
  try {
    iterator = provider.stream(request, { signal, requestId })[Symbol.asyncIterator]();
    for (;;) {
      const pending = iterator.next();
      const step = await Promise.race([abort.promise, pending]);
      if (step === ABORTED) {
        pending.catch(logBackgroundError("abandoned stream read failed"));
        return cancelled();
      }
      if (step.done === true) {
        break;
      }
      // Cancel wins over anything already queued, even a received `done`.
      if (signal.aborted) {
        return cancelled();
      }
      const outcome = handleEvent(step.value);
      if (outcome !== undefined) {
        return outcome;
      }
    }
  } catch (error) {
    if (error instanceof EventBusError) {
      throw error;
    }
    return failed(error);
  } finally {
    abort.dispose();
    closeInBackground(iterator);
  }
  return signal.aborted ? cancelled() : malformed();

  function handleEvent(event: ModelStreamEvent): ModelTurnResult | undefined {
    switch (event.type) {
      case "text-delta":
        return handleTextDelta(event.text);
      case "usage":
        usage = event.usage;
        return undefined;
      case "done":
        return handleDone(event.finishReason);
      case "error":
        return failed(event.error);
      case "tool-call-delta":
        producedOutput = true;
        return undefined;
      case "tool-call-complete":
        producedOutput = true;
        toolCalls.push(event.toolCall);
        return toolCalls.length > MAX_TOOL_CALLS_PER_TURN ? malformed() : undefined;
    }
  }

  // Not a `switch` on the typed union: a gateway can send a reason the contract does not list.
  function handleDone(finishReason: string): ModelTurnResult {
    if (finishReason === "stop" || finishReason === "length") {
      return completed(finishReason);
    }
    if (finishReason === "tool_calls" && toolCalls.length > 0) {
      return { kind: "tool_calls", text: accumulator.text, toolCalls, usage };
    }
    return malformed();
  }

  function handleTextDelta(chunk: string): ModelTurnResult | undefined {
    // SQLite would store a lone surrogate as U+FFFD, so none is published or kept.
    const text = withoutTrailingHighSurrogate(carriedHighSurrogate + chunk).replace(
      LONE_SURROGATES,
      "",
    );
    if (text === "") {
      return undefined;
    }
    const room = MAX_ASSISTANT_TEXT_LENGTH - accumulator.text.length;
    if (text.length <= room) {
      publishAndAccumulate(text);
      return undefined;
    }
    publishAndAccumulate(cutAtCodePoint(text, room));
    return completed("length");
  }

  // Splits off a trailing high surrogate into the carry, so no piece ends inside a pair.
  function withoutTrailingHighSurrogate(text: string): string {
    carriedHighSurrogate = "";
    const last = text.charCodeAt(text.length - 1);
    if (last < HIGH_SURROGATE_MIN || last > HIGH_SURROGATE_MAX) {
      return text;
    }
    carriedHighSurrogate = text.slice(-1);
    return text.slice(0, -1);
  }

  // The text grows only by pieces the bus accepted, so storage never holds more than clients saw.
  function publishAndAccumulate(text: string): void {
    if (text === "") {
      return;
    }
    publisher.delta(messageId, text, (piece) => {
      accumulator.text += piece;
      producedOutput = true;
    });
  }

  // An empty answer is useless, and some gateways reject empty assistant content in the history.
  function completed(finishReason: "stop" | "length"): ModelTurnResult {
    return accumulator.text === ""
      ? malformed()
      : { kind: "answer", text: accumulator.text, finishReason, usage };
  }

  function malformed(): ModelTurnResult {
    return {
      kind: "failed",
      text: accumulator.text,
      error: safeRunError("malformed-response", false),
      producedOutput,
      usage,
    };
  }

  // Not awaited: a provider that ignores the abort may never finish closing.
  function closeInBackground(openIterator: AsyncIterator<ModelStreamEvent> | undefined): void {
    if (openIterator?.return === undefined) {
      return;
    }
    try {
      openIterator.return().catch(logBackgroundError("closing the provider stream failed"));
    } catch (error) {
      logBackgroundError("closing the provider stream failed")(error);
    }
  }

  function logBackgroundError(message: string): (error: unknown) => void {
    return (error) => {
      logger.warn({ requestId, ...describeError(error) }, message);
    };
  }
}

interface AbortWatch {
  readonly promise: Promise<typeof ABORTED>;
  /** Removes the listener, so a finished run leaves nothing on the signal. */
  dispose(): void;
}

function whenAborted(signal: AbortSignal): AbortWatch {
  if (signal.aborted) {
    return { promise: Promise.resolve(ABORTED), dispose: () => undefined };
  }
  let onAbort: () => void = () => undefined;
  const promise = new Promise<typeof ABORTED>((resolve) => {
    onAbort = () => {
      resolve(ABORTED);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return {
    promise,
    dispose: () => {
      signal.removeEventListener("abort", onAbort);
    },
  };
}

function cutAtCodePoint(text: string, maxLength: number): string {
  const cut = text.slice(0, maxLength);
  const last = cut.charCodeAt(cut.length - 1);
  const splitsPair = last >= HIGH_SURROGATE_MIN && last <= HIGH_SURROGATE_MAX;
  return splitsPair ? cut.slice(0, -1) : cut;
}
