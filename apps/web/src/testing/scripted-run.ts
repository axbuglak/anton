import type { StreamOptions } from "@anton/api-client";
import type { AntonEvent } from "@anton/shared";

export interface StreamCall {
  readonly runId: string;
  readonly afterSeq: number;
}

export interface ScriptedRun {
  /** Plug into `createFakeApiClient(..., { streamRunEvents: run.stream })`. */
  stream(runId: string, options?: StreamOptions): AsyncGenerator<AntonEvent, void, void>;
  /** Delivers an event to the consumer waiting on the stream (or queues it). */
  push(event: AntonEvent): void;
  /** Makes the stream throw `error` once the queued events were consumed. */
  fail(error: unknown): void;
  /** Ends the stream normally once the queued events were consumed. */
  end(): void;
  readonly calls: readonly StreamCall[];
  /** True once the consumer's signal aborted or the generator was closed early. */
  readonly isAborted: boolean;
}

type Item =
  | { readonly kind: "event"; readonly event: AntonEvent }
  | { readonly kind: "fail"; readonly error: unknown }
  | { readonly kind: "end" };

/**
 * A hand-driven event stream. The queue is shared by calls: a reattach after a failure keeps
 * reading what the test pushes next, and each call is recorded in `calls`.
 */
export function createScriptedRun(): ScriptedRun {
  const queue: Item[] = [];
  const calls: StreamCall[] = [];
  let wake: (() => void) | null = null;
  let aborted = false;

  const enqueue = (item: Item): void => {
    queue.push(item);
    wake?.();
  };

  // Resolves when an item is queued, rejects with the abort reason when the signal fires.
  const nextItem = async (signal: AbortSignal | undefined): Promise<Item> => {
    for (;;) {
      signal?.throwIfAborted();
      const item = queue.shift();
      if (item !== undefined) return item;
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          cleanup();
          aborted = true;
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the abort reason is arbitrary
          reject(signal?.reason);
        };
        const cleanup = (): void => {
          wake = null;
          signal?.removeEventListener("abort", onAbort);
        };
        wake = () => {
          cleanup();
          resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  };

  async function* stream(
    runId: string,
    options: StreamOptions = {},
  ): AsyncGenerator<AntonEvent, void, void> {
    calls.push({ runId, afterSeq: options.afterSeq ?? 0 });
    let finished = false;
    try {
      for (;;) {
        const item = await nextItem(options.signal);
        if (item.kind === "end") {
          finished = true;
          return;
        }
        if (item.kind === "fail") {
          finished = true;
          throw item.error;
        }
        yield item.event;
      }
    } finally {
      if (!finished) aborted = true;
    }
  }

  return {
    stream,
    push: (event) => {
      enqueue({ kind: "event", event });
    },
    fail: (error) => {
      enqueue({ kind: "fail", error });
    },
    end: () => {
      enqueue({ kind: "end" });
    },
    calls,
    get isAborted() {
      return aborted;
    },
  };
}
