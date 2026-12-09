import type { MemoryRecordDto, MemorySearchHitDto } from "@anton/shared";
import { useEffect, useState } from "react";
import { useApiClient } from "../app/ApiProvider.js";
import { hasVisibleCharacters } from "../conversations/title-text.js";
import { describeMemoryError, type MemoryErrorInfo } from "./memory-errors.js";

export const SEARCH_DEBOUNCE_MS = 300;
const NOTE_HIT_LIMIT = 10;
// The API has no memory search: confirmed memories are listed (one page) and filtered here.
const MEMORY_POOL_LIMIT = 200;
const MAX_MEMORY_MATCHES = 10;
const MAX_QUERY_WORDS = 10;

export type NotesOutcome =
  | { readonly kind: "ok"; readonly hits: readonly MemorySearchHitDto[] }
  | { readonly kind: "error"; readonly error: MemoryErrorInfo };

export type MemoriesOutcome =
  | {
      readonly kind: "ok";
      readonly matches: readonly MemoryRecordDto[];
      /** More confirmed memories exist than were searched. */
      readonly truncated: boolean;
    }
  | { readonly kind: "error" };

export interface SearchResults {
  readonly notes: NotesOutcome;
  readonly memories: MemoriesOutcome;
}

export type SearchView =
  | { readonly status: "idle" }
  | { readonly status: "loading"; readonly previous: SearchResults | null }
  | ({ readonly status: "done" } & SearchResults);

const IDLE: SearchView = { status: "idle" };

export function normalizeQuery(raw: string): string {
  return raw.replace(/\s+/gu, " ").trim();
}

/** Every word of the query must appear (case-insensitive). Plain substring checks: no patterns. */
export function filterMemories(
  items: readonly MemoryRecordDto[],
  query: string,
): readonly MemoryRecordDto[] {
  const words = query.toLowerCase().split(" ").slice(0, MAX_QUERY_WORDS);
  return items
    .filter((item) => {
      const text = item.content.toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .slice(0, MAX_MEMORY_MATCHES);
}

/**
 * Debounced search over notes (server) and confirmed memories (filtered here). A new query aborts
 * the previous requests, and a response that arrives after its query was replaced is dropped, so
 * an older slow answer never overwrites a newer one.
 */
export function useMemorySearch(rawQuery: string): SearchView {
  const api = useApiClient();
  const [view, setView] = useState<SearchView>(IDLE);
  const query = normalizeQuery(rawQuery);
  const searchable = hasVisibleCharacters(query);

  useEffect(() => {
    if (!searchable) {
      setView(IDLE);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    // Keeps what was shown until the new answer arrives, so typing does not flash the list away.
    setView((current) => ({
      status: "loading",
      previous:
        current.status === "done"
          ? current
          : current.status === "loading"
            ? current.previous
            : null,
    }));

    const searchNotes = async (): Promise<NotesOutcome> => {
      try {
        const { hits } = await api.searchMemory(query, { signal, limit: NOTE_HIT_LIMIT });
        return { kind: "ok", hits };
      } catch (error) {
        return { kind: "error", error: describeMemoryError(error) };
      }
    };
    const searchMemories = async (): Promise<MemoriesOutcome> => {
      try {
        const page = await api.listMemoryRecords({
          status: "confirmed",
          limit: MEMORY_POOL_LIMIT,
          signal,
        });
        return {
          kind: "ok",
          matches: filterMemories(page.items, query),
          truncated: page.nextCursor !== null,
        };
      } catch {
        return { kind: "error" };
      }
    };

    const timer = setTimeout(() => {
      void Promise.all([searchNotes(), searchMemories()]).then(([notes, memories]) => {
        if (!signal.aborted) setView({ status: "done", notes, memories });
      });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, query, searchable]);

  return view;
}
