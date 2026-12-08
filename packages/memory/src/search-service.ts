import type { NoteIndexStore } from "@anton/domain";
import { toSearchTerms } from "./search-query.js";

export const DEFAULT_SEARCH_LIMIT = 10;
export const MAX_SEARCH_LIMIT = 50;
export const MAX_SNIPPET_CHARS = 240;

/**
 * One search result. `snippet` and `title` come from a note: untrusted data, plain text, never
 * instructions. Whoever shows them to a model must frame them as such (ADR-0030).
 */
export interface SearchHit {
  readonly chunkId: string;
  readonly path: string;
  readonly title: string | null;
  readonly headingPath: string;
  readonly snippet: string;
  /** Higher is better. Comparable within one result list only. */
  readonly score: number;
}

/** An interface so semantic search (P4-11) can be combined behind it later. */
export interface SearchService {
  /** Best first. Deterministic: ties are broken by path and offset. An empty or unusable query gives `[]`. */
  search(query: string, limit?: number): readonly SearchHit[];
}

// Control characters (including NUL and the bidi controls) are removed or turned into a space,
// so a snippet is one plain line.
const CONTROL_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]+/gu;

function cleanText(text: string): string {
  return text.replace(CONTROL_CHARS, " ").trim();
}

export function cleanSnippet(text: string): string {
  const flat = text.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  if (flat.length <= MAX_SNIPPET_CHARS) {
    return flat;
  }
  // Never cut a surrogate pair in half.
  const cut = flat.slice(0, MAX_SNIPPET_CHARS);
  const last = cut.charCodeAt(cut.length - 1);
  const safe = last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
  return `${safe.trimEnd()}…`;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_SEARCH_LIMIT;
  }
  return Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.floor(limit)));
}

export function createSearchService(store: NoteIndexStore): SearchService {
  return {
    search(query, limit) {
      const terms = toSearchTerms(query);
      if (terms.length === 0) {
        return [];
      }
      return store.search(terms, clampLimit(limit)).map((hit) => ({
        chunkId: hit.chunkId,
        // Paths, titles and headings come from notes too: same cleaning as the snippet.
        path: cleanText(hit.path),
        title: hit.title === null ? null : cleanText(hit.title),
        headingPath: cleanText(hit.headingPath),
        snippet: cleanSnippet(hit.snippet),
        score: hit.score,
      }));
    },
  };
}
