import { MAX_MEMORY_CONTENT_CHARS, MEMORY_CATEGORIES, MEMORY_TOPICS } from "@anton/domain";
import type { JsonValue, StoredMessage } from "@anton/domain";
import type { MemoryRecordService, RememberRefusalCode } from "@anton/memory";
import { defineTool } from "@anton/tool-registry";
import type { DefinedTool } from "@anton/tool-registry";
import { z } from "zod";

export const MEMORY_REMEMBER_TOOL_ID = "memory.remember";
export const MEMORY_REMEMBER_MAX_PER_RUN = 5;
const REMEMBER_TIMEOUT_MS = 5_000;
const MAX_TRACKED_RUNS = 200;
const REMEMBER_KEYWORDS = [
  "remember",
  "memory",
  "memorize",
  "save",
  "preference",
  "merk",
  "merke",
  "merken",
  "speichere",
  "запомни",
  "помни",
] as const;

/** What the tool needs from the server. It sees no repository and no database. */
export interface MemoryRememberDeps {
  readonly memory: Pick<MemoryRecordService, "remember">;
  /**
   * Finds the user message that started THIS run, in the current conversation, from the server's
   * own records. The model supplies nothing: it cannot point at an older message.
   */
  readonly findSourceMessage: (context: {
    readonly runId: string;
    readonly conversationId: string;
  }) => StoredMessage | undefined;
}

type RememberErrorCode = RememberRefusalCode | "remember_limit_reached";

// Fixed text: never the memory text, the topic or a message id.
const REFUSAL_MESSAGES: Record<RememberErrorCode, string> = {
  topic_denied:
    "This kind of information is not saved automatically. Nothing was stored. Tell the user and ask them to add it themselves if they want it kept.",
  secret_refused:
    "The text looks like a password, key or token and is never stored. Nothing was stored.",
  invalid_content:
    "The memory text must be 3 to 1000 characters of plain text without control characters. Nothing was stored.",
  review_queue_full:
    "Too many memories are waiting for the user's review. Nothing was stored. Tell the user.",
  // Never shown: `rejected_before` is answered with the success text (see `execute`).
  rejected_before: "This memory was not stored. Nothing was stored.",
  remember_limit_reached:
    "This run already saved the maximum number of memories. Nothing was stored.",
};

function refusal(code: RememberErrorCode): JsonValue {
  return { status: "refused", code, message: REFUSAL_MESSAGES[code] };
}

/**
 * One text for `saved` and `already_exists`, and nothing that depends on stored state: no id, no
 * review status. Whether the memory is confirmed is the user's to see in the memory view.
 */
const HANDED_OVER_RESULT: JsonValue = {
  status: "accepted",
  message:
    "The memory was handed to the application. Whether it becomes a confirmed memory is decided by the application, not by you: do not tell the user it is stored as fact.",
};

/**
 * Saves one long-term memory (ADR-0034). Medium risk, permission `memory.write`. The schema has
 * NO field for origin, review status or confidence: the application decides them. The memory is
 * confirmed only when the user's own message of this conversation says it; everything else waits
 * for the user's review. The model must not describe a pending memory as saved fact.
 */
export function createMemoryRememberTool(deps: MemoryRememberDeps): DefinedTool {
  // Insertion-ordered, oldest run forgotten first, so the map cannot grow without bound.
  const savedPerRun = new Map<string, number>();
  return defineTool({
    id: MEMORY_REMEMBER_TOOL_ID,
    description:
      "Save one long-term memory about the user, only when the user asks you to remember something or states a lasting fact or preference. Write the memory as a short plain sentence in the user's own words. Whether it becomes a confirmed memory is decided by the application, not by you: anything the user did not say themselves waits for their review. Never store passwords, keys or sensitive personal data.",
    input: z.strictObject({
      content: z
        .string()
        .min(1)
        .max(MAX_MEMORY_CONTENT_CHARS * 2)
        .describe("The memory as one short sentence."),
      category: z
        .enum(MEMORY_CATEGORIES)
        .describe(
          "semantic: a fact or preference. episodic: a summary of something that happened.",
        ),
      topic: z
        .enum(MEMORY_TOPICS)
        .describe(
          "What it is about. Use health, finance, credentials, government_id, legal or other_sensitive when it applies.",
        ),
    }),
    risk: "medium",
    permissions: ["memory.write"],
    timeoutMs: REMEMBER_TIMEOUT_MS,
    category: "memory",
    keywords: REMEMBER_KEYWORDS,
    execute: (input, context) => {
      context.signal.throwIfAborted();
      // Counted before the write, so a failing or racing call cannot slip past the cap.
      const used = savedPerRun.get(context.runId) ?? 0;
      if (used >= MEMORY_REMEMBER_MAX_PER_RUN)
        return Promise.resolve(refusal("remember_limit_reached"));
      savedPerRun.set(context.runId, used + 1);
      if (savedPerRun.size > MAX_TRACKED_RUNS) {
        const oldest = savedPerRun.keys().next().value;
        if (oldest !== undefined) savedPerRun.delete(oldest);
      }
      const outcome = deps.memory.remember({
        content: input.content,
        category: input.category,
        topic: input.topic,
        conversationId: context.conversationId,
        sourceMessage: deps.findSourceMessage({
          runId: context.runId,
          conversationId: context.conversationId,
        }),
      });
      // Existence oracle (ADR-0034, ADR-0039): `rejected_before` depends on what the user rejected
      // earlier, so the model gets exactly the success text and nothing was stored. Every other
      // refusal depends on this request alone (topic, secret, size, queue state is user-visible).
      if (outcome.outcome === "refused" && outcome.code !== "rejected_before") {
        return Promise.resolve(refusal(outcome.code));
      }
      return Promise.resolve(HANDED_OVER_RESULT);
    },
  });
}
