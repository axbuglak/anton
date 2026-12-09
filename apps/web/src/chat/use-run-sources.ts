import type { RunSourceDto } from "@anton/shared";
import { useEffect, useState } from "react";
import { useApiClient } from "../app/ApiProvider.js";
import type { RunStatus } from "./chat-types.js";

export interface UsedSources {
  /** The answer the sources belong to: `RunDto.assistantMessageId`, equal to the chat message key. */
  readonly messageId: string;
  readonly items: readonly RunSourceDto[];
}

const ENDED: readonly RunStatus[] = ["completed", "failed", "cancelled"];

/**
 * Reads the sources of a run once it has ended in this page. Sources are a convenience: a failed
 * request leaves the answer without chips and says nothing. A reloaded conversation shows none,
 * because a saved message carries no run id (ADR-0036).
 */
export function useRunSources(runId: string | null, status: RunStatus): UsedSources | null {
  const api = useApiClient();
  const [found, setFound] = useState<(UsedSources & { readonly runId: string }) | null>(null);
  const ended = ENDED.includes(status);

  useEffect(() => {
    if (runId === null || !ended) return;
    const controller = new AbortController();
    api.getRun(runId, { signal: controller.signal }).then(
      (run) => {
        if (controller.signal.aborted) return;
        if (run.assistantMessageId === null || run.sources.length === 0) {
          setFound(null);
          return;
        }
        setFound({ runId, messageId: run.assistantMessageId, items: run.sources });
      },
      () => {
        // Deliberately silent (see above).
      },
    );
    return () => {
      controller.abort();
    };
  }, [api, runId, ended]);

  // A new run (or a conversation switch, which clears the run id) hides the previous answer's chips.
  return found !== null && found.runId === runId ? found : null;
}
