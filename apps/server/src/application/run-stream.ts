import { EventBusError } from "@anton/domain";
import type { Usage } from "@anton/domain";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "@anton/model-providers";
import { MAX_ASSISTANT_TEXT_LENGTH, safeRunError } from "@anton/shared";
import type { Logger } from "../logging/logger.js";
import { describeError } from "./log-fields.js";
import { toRunError } from "./map-provider-error.js";
import type { RunPublisher } from "./run-event-publisher.js";
import type { RunOutcome } from "./run-outcome.js";

export interface ConsumeStreamArgs {
  readonly provider: ModelProvider;
  readonly request: ModelRequest;
  readonly signal: AbortSignal;
  readonly requestId: string;
  readonly publisher: RunPublisher;
  readonly logger: Logger;
  /** Written as text arrives, so the caller still has the partial answer if this rejects. */
  readonly accumulator: { text: string };
}

const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;

// Same shape as the user text validator: a surrogate unit without its partner.
const LONE_SURROGATES = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const ABORTED = Symbol("aborted");

/**
 * Reads the provider stream, publishes a delta per text chunk and accumulates the text. Resolves
 * with how it ended (completed, failed, cancelled) and never throws for provider failures. An
 * `EventBusError` from the publisher is not a provider failure: it rejects, and the caller decides.
 *
 * Each read races the abort signal, so a provider that ignores the signal or never yields cannot
 * hold the run: the iterator is then closed in the background and the run ends as cancelled.
 */
export async function consumeStream(args: ConsumeStreamArgs): Promise<RunOutcome> {
  const { provider, request, signal, requestId, publisher, logger, accumulator } = args;
  let usage: Usage | null = null;
  // A high surrogate at the end of a chunk waits here for its low surrogate in the next chunk.
  let carriedHighSurrogate = "";

  const cancelled = (): RunOutcome => ({ kind: "cancelled", text: accumulator.text });
  const failed = (error: unknown): RunOutcome =>
    signal.aborted
      ? cancelled()
      : { kind: "failed", text: accumulator.text, error: toRunError(error) };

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

  function handleEvent(event: ModelStreamEvent): RunOutcome | undefined {
    switch (event.type) {
      case "text-delta":
        return handleTextDelta(event.text);
      case "usage":
        usage = event.usage;
        return undefined;
      case "done":
        // Not `=== "tool_calls"`: a gateway can send a reason the typed contract does not list.
        return event.finishReason === "stop" || event.finishReason === "length"
          ? completed(event.finishReason)
          : malformed();
      case "error":
        return failed(event.error);
      case "tool-call-delta":
      case "tool-call-complete":
        // Tools arrive in Phase 3. Until then a tool call is not acted on.
        return undefined;
    }
  }

  function handleTextDelta(chunk: string): RunOutcome | undefined {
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
    publisher.delta(text, (piece) => {
      accumulator.text += piece;
    });
  }

  // An empty answer is useless, and some gateways reject empty assistant content in the history.
  function completed(finishReason: "stop" | "length"): RunOutcome {
    return accumulator.text === ""
      ? malformed()
      : { kind: "completed", text: accumulator.text, finishReason, usage };
  }

  function malformed(): RunOutcome {
    return {
      kind: "failed",
      text: accumulator.text,
      error: safeRunError("malformed-response", false),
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
