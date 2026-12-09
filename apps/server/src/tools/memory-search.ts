import type { MemoryRecordService } from "@anton/memory";
import { DEFAULT_MEMORY_SEARCH_LIMIT, MAX_MEMORY_SEARCH_LIMIT } from "@anton/memory";
import { defineTool } from "@anton/tool-registry";
import type { DefinedTool } from "@anton/tool-registry";
import { z } from "zod";

export const MEMORY_SEARCH_TOOL_ID = "memory.search";
/** Carried by every result. A memory is text the user confirmed, but it can have been written under prompt injection. */
export const MEMORY_TRUST_LABEL = "stored memory";
export const MEMORY_SEARCH_MAX_QUERY_LENGTH = 500;
const SEARCH_TIMEOUT_MS = 5_000;
const SEARCH_KEYWORDS = [
  "memory",
  "memories",
  "recall",
  "preference",
  "preferences",
  "gedaechtnis",
  "erinnerung",
  "erinnern",
  "merken",
  "память",
  "памяти",
  "вспомни",
  "помнишь",
  "згадай",
  "памятай",
] as const;

/**
 * Search over the user's CONFIRMED memories. Pending, rejected and deleted memories are never
 * returned (the index holds confirmed rows only). Read-only, low risk. Text and category come
 * from stored memory text: untrusted data, so the result says so and the pipeline frames it.
 */
export function createMemorySearchTool(memory: Pick<MemoryRecordService, "search">): DefinedTool {
  return defineTool({
    id: MEMORY_SEARCH_TOOL_ID,
    description:
      "Search the long-term memories the user confirmed (facts and preferences) by keywords. Returns the memory text, category and id. Use obsidian.search for the user's notes instead.",
    input: z.strictObject({
      query: z
        .string()
        .min(1)
        .max(MEMORY_SEARCH_MAX_QUERY_LENGTH)
        .describe("Words to look for in the memories."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_MEMORY_SEARCH_LIMIT)
        .optional()
        .describe(`Maximum hits, default ${String(DEFAULT_MEMORY_SEARCH_LIMIT)}.`),
    }),
    risk: "low",
    permissions: ["memory.read"],
    timeoutMs: SEARCH_TIMEOUT_MS,
    category: "memory",
    keywords: SEARCH_KEYWORDS,
    execute: (input, context) => {
      context.signal.throwIfAborted();
      const hits = memory.search(input.query, input.limit);
      return Promise.resolve({
        status: "ok",
        trust: MEMORY_TRUST_LABEL,
        count: hits.length,
        results: hits.map((hit) => ({
          id: hit.id,
          content: hit.content,
          category: hit.category,
          origin: hit.origin,
          score: hit.score,
        })),
      });
    },
  });
}
