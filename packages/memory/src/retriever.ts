import type {
  MemoryRepository,
  NoteIndexStore,
  PassageHit,
  RetrievalItem,
  RetrievalRequest,
  Retriever,
} from "@anton/domain";
import { foldTerm, foldWords, toRetrievalTerms } from "./retrieval-terms.js";

// The keyword retriever (P4-08, ADR-0035): a deterministic read of the two FTS5 indexes. It runs no
// tool, writes nothing and calls no model. The query is plain words only (`toRetrievalTerms`), and
// the stores quote every term again, so no text from a message can act as search syntax.

/** Longest excerpt of one item, in UTF-16 units. A note chunk is at most this long anyway. */
export const MAX_EXCERPT_CHARS = 1500;
/** The same note supplies at most this many non-overlapping passages. */
export const MAX_PASSAGES_PER_NOTE = 2;
/** Candidates fetched per index, as a multiple of the item cap, before dedupe and relevance checks. */
const CANDIDATE_FACTOR = 8;
/** Hard cap on candidates per index, so a large K never turns into a large scan. */
const MAX_CANDIDATES = 60;
/** With this many query words or more, a passage must hold at least two of them. */
const TWO_WORD_QUERY = 3;
/** Slots kept for memories while notes have enough hits: one in this many (rounded down, at least 1). */
const MEMORY_SLOT_DIVISOR = 3;

export const NOTE_TRUST_LABEL = "user-authored note";
/** A note under `Anton/`: the assistant may have written it from web or mail text (P4-06). */
export const ASSISTANT_NOTE_TRUST_LABEL = "assistant-created note";
export const MEMORY_TRUST_LABEL = "stored memory";
/** A confirmed memory whose origin is not a direct user statement (an import or a model inference). */
export const INFERRED_MEMORY_TRUST_LABEL = "model-inferred memory";
const ASSISTANT_FOLDER = "anton";

export interface RetrieverDeps {
  /** Absent without a vault. */
  readonly notes?: Pick<NoteIndexStore, "searchPassages"> | undefined;
  readonly memories: Pick<MemoryRepository, "searchAny">;
  /**
   * Defence in depth: the vault policy again, at query time, on every hit (`memory` may not import
   * the vault package, so `apps/server` injects `createVaultPolicy(...).canRead`). A hit whose path
   * is not readable now (for example a stale row of a folder excluded since) is dropped. Absent:
   * no extra filter (tests).
   */
  readonly isPathReadable?: ((path: string) => boolean) | undefined;
}

function candidatesFor(maxItems: number): number {
  return Math.min(MAX_CANDIDATES, maxItems * CANDIDATE_FACTOR);
}

function noteLabel(path: string): RetrievalItem["trust"] {
  const first = path.split("/")[0] ?? "";
  return first.normalize("NFC").toLowerCase() === ASSISTANT_FOLDER
    ? ASSISTANT_NOTE_TRUST_LABEL
    : NOTE_TRUST_LABEL;
}

function minimumMatchedTerms(termCount: number): number {
  return termCount >= TWO_WORD_QUERY ? 2 : 1;
}

function matchedTerms(terms: readonly string[], text: string): number {
  const words = foldWords(text);
  return terms.filter((term) => words.has(foldTerm(term))).length;
}

function clip(text: string): string {
  if (text.length <= MAX_EXCERPT_CHARS) return text;
  const cut = text.slice(0, MAX_EXCERPT_CHARS);
  const last = cut.charCodeAt(cut.length - 1);
  // Never leave half of a surrogate pair at the cut.
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function overlaps(first: PassageHit, second: PassageHit): boolean {
  return first.startOffset < second.endOffset && second.startOffset < first.endOffset;
}

/** Best first in, best first out: drops a chunk that overlaps a kept one, and caps passages per note. */
function dedupePassages(hits: readonly PassageHit[]): PassageHit[] {
  const kept: PassageHit[] = [];
  for (const hit of hits) {
    const sameNote = kept.filter((other) => other.path === hit.path);
    if (sameNote.length >= MAX_PASSAGES_PER_NOTE) continue;
    if (sameNote.some((other) => overlaps(other, hit))) continue;
    kept.push(hit);
  }
  return kept;
}

function toNoteItem(hit: PassageHit): RetrievalItem {
  return {
    sourceType: "note",
    sourceRef: hit.path,
    ...(hit.title === null || hit.title === "" ? {} : { title: hit.title }),
    ...(hit.headingPath === "" ? {} : { headingPath: hit.headingPath }),
    text: clip(hit.text),
    trust: noteLabel(hit.path),
    timestamp: hit.modifiedAt,
    score: hit.score,
    chunkId: hit.chunkId,
    contentHash: hit.contentHash,
  };
}

/**
 * Merge rule: bm25 scores of two different indexes are not comparable, so the two lists are never
 * sorted together. Notes come first (direct source text before a generated summary, spec 7.9) and
 * memories are appended. A memory slot is reserved (one third of the cap, at least one when the cap
 * is 2 or more), so a few strong notes cannot push every memory out. A list that has fewer hits
 * than its share leaves the slots to the other list.
 */
function mergeLists<Item>(
  notes: readonly Item[],
  memories: readonly Item[],
  maxItems: number,
): Item[] {
  const memorySlots = maxItems >= 2 ? Math.max(1, Math.floor(maxItems / MEMORY_SLOT_DIVISOR)) : 0;
  const noteSlots = maxItems - Math.min(memories.length, memorySlots);
  const takenNotes = notes.slice(0, noteSlots);
  const takenMemories = memories.slice(0, maxItems - takenNotes.length);
  return [...takenNotes, ...takenMemories];
}

export function createKeywordRetriever(deps: RetrieverDeps): Retriever {
  function noteItems(terms: readonly string[], maxItems: number): RetrievalItem[] {
    if (deps.notes === undefined) return [];
    const needed = minimumMatchedTerms(terms.length);
    const hits = deps.notes
      .searchPassages(terms, candidatesFor(maxItems))
      .filter((hit) => deps.isPathReadable?.(hit.path) ?? true)
      .filter(
        (hit) => matchedTerms(terms, `${hit.title ?? ""} ${hit.headingPath} ${hit.text}`) >= needed,
      );
    return dedupePassages(hits).map(toNoteItem);
  }

  function memoryItems(terms: readonly string[], maxItems: number): RetrievalItem[] {
    const needed = minimumMatchedTerms(terms.length);
    return deps.memories
      .searchAny(terms, candidatesFor(maxItems))
      .filter((hit) => matchedTerms(terms, hit.content) >= needed)
      .map((hit) => ({
        sourceType: "memory" as const,
        sourceRef: hit.id,
        text: clip(hit.content),
        trust:
          hit.origin === "direct_user_statement" ? MEMORY_TRUST_LABEL : INFERRED_MEMORY_TRUST_LABEL,
        timestamp: hit.updatedAt,
        score: hit.score,
        chunkId: null,
        contentHash: null,
      }));
  }

  return {
    retrieve(request: RetrievalRequest): readonly RetrievalItem[] {
      const maxItems = Math.floor(request.maxItems);
      if (!Number.isFinite(maxItems) || maxItems < 1) return [];
      const terms = toRetrievalTerms(request.queryText);
      if (terms.length === 0) return [];
      return mergeLists(noteItems(terms, maxItems), memoryItems(terms, maxItems), maxItems);
    },
  };
}
