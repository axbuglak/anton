import type { RunError, Usage } from "@anton/domain";

/** How a streamed model answer ended. `text` is what was received so far, for persistence. */
export type RunOutcome =
  | {
      readonly kind: "completed";
      readonly text: string;
      readonly finishReason: "stop" | "length";
      readonly usage: Usage | null;
    }
  | { readonly kind: "failed"; readonly text: string; readonly error: RunError }
  | { readonly kind: "cancelled"; readonly text: string };
