import { defineTool } from "@anton/tool-registry";
import type { DefinedTool } from "@anton/tool-registry";
import type { SearchHit } from "@anton/memory";
import { z } from "zod";

export const OBSIDIAN_SEARCH_TOOL_ID = "obsidian.search";
/** Label carried by every result: notes are written by the user or pasted from elsewhere. */
export const NOTE_TRUST_LABEL = "user-authored note";
export const OBSIDIAN_SEARCH_MAX_QUERY_LENGTH = 500;
export const OBSIDIAN_SEARCH_DEFAULT_LIMIT = 8;
export const OBSIDIAN_SEARCH_MAX_LIMIT = 20;
const SEARCH_TIMEOUT_MS = 5_000;
// Keywords feed deterministic tool discovery. Russian and Ukrainian match through keywords only,
// and a query word must be a prefix of a keyword, so common inflected forms are listed.
const SEARCH_KEYWORDS = [
  "notes",
  "note",
  "vault",
  "obsidian",
  "search",
  "find",
  "notiz",
  "notizen",
  "suche",
  "заметки",
  "заметках",
  "поиск",
  "нотатки",
  "нотатках",
  "пошук",
  "знайди",
] as const;

/** The part of the memory service this tool needs. */
export interface NoteSearcher {
  search(query: string, limit?: number): readonly SearchHit[];
}

/**
 * Full-text search over the indexed notes. A thin wrapper: ranking, the vault policy and query
 * hardening all live in the search service. Titles, headings and snippets are note content, so
 * they are untrusted data: the result says so, and the pipeline frames it (ADR-0022).
 */
export function createObsidianSearchTool(notes: NoteSearcher): DefinedTool {
  return defineTool({
    id: OBSIDIAN_SEARCH_TOOL_ID,
    description:
      "Search the user's Obsidian notes by keywords. Returns the note path, heading path, a snippet and a score for each hit. Use obsidian.read to open a note. Cite the path in your answer.",
    input: z.strictObject({
      query: z
        .string()
        .min(1)
        .max(OBSIDIAN_SEARCH_MAX_QUERY_LENGTH)
        .describe("Words to look for in the notes."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(OBSIDIAN_SEARCH_MAX_LIMIT)
        .optional()
        .describe(`Maximum hits, default ${String(OBSIDIAN_SEARCH_DEFAULT_LIMIT)}.`),
    }),
    risk: "low",
    permissions: ["memory.read"],
    timeoutMs: SEARCH_TIMEOUT_MS,
    category: "obsidian",
    keywords: SEARCH_KEYWORDS,
    execute: (input, context) => {
      context.signal.throwIfAborted();
      const hits = notes.search(input.query, input.limit ?? OBSIDIAN_SEARCH_DEFAULT_LIMIT);
      return Promise.resolve({
        status: "ok",
        trust: NOTE_TRUST_LABEL,
        count: hits.length,
        results: hits.map((hit) => ({
          path: hit.path,
          title: hit.title,
          headingPath: hit.headingPath,
          snippet: hit.snippet,
          score: hit.score,
        })),
      });
    },
  });
}
