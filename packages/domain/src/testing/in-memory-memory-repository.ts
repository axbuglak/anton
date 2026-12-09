import type {
  MemoryActor,
  MemoryEvent,
  MemoryRecord,
  MemoryReviewStatus,
} from "../memory-record.js";
import {
  MEMORY_CATEGORIES,
  MEMORY_ORIGINS,
  MEMORY_SOURCE_TYPES,
  MemoryRecordError,
  isAllowedReviewTransition,
  normalizeMemoryContent,
  memoryMatchKey,
  provenanceDefaults,
  statusAfterEdit,
} from "../memory-record.js";
import type {
  MemoryListFilter,
  MemoryRepository,
  MemoryRepositoryDeps,
  MemorySearchHit,
  MemoryStatusCounts,
  NewMemory,
} from "../memory-repository.js";
import type { Page, PageRequest } from "../pagination.js";
import { resolvePageLimit } from "../pagination.js";
import { RepositoryError } from "../repository-errors.js";

const TERM_PATTERN = /[\p{L}\p{N}\p{M}]+/gu;
const LATIN_MARKS = /(\p{Script=Latin})\p{M}+/gu;

// Mirrors the unicode61 tokenizer with remove_diacritics 2 as measured on SQLite: marks are removed
// from LATIN letters only. Cyrillic stays as written ("свёкла" does not match "свекла", "Йод" does
// not match "иод"), so the fake never finds more than the real index. Result ORDER of `search`
// and `searchAny` is newest first here, not bm25: callers and tests compare sets only.
function tokens(text: string): Set<string> {
  const folded = text.normalize("NFD").replace(LATIN_MARKS, "$1").normalize("NFC").toLowerCase();
  return new Set(folded.match(TERM_PATTERN) ?? []);
}

function isIso(value: string): boolean {
  const time = new Date(value);
  return !Number.isNaN(time.getTime()) && time.toISOString() === value;
}

interface Row {
  record: MemoryRecord;
  readonly matchKey: string;
  readonly seq: number;
}

// Cursors are opaque by convention only and not interchangeable with the SQLite ones.
function encodeCursor(createdAt: string, id: string): string {
  return encodeURIComponent(JSON.stringify([createdAt, id]));
}

function decodeCursor(cursor: string): { createdAt: string; id: string } {
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(cursor));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      isIso(parsed[0]) &&
      typeof parsed[1] === "string" &&
      parsed[1].startsWith("mem_") &&
      cursor.length <= 512
    ) {
      return { createdAt: parsed[0], id: parsed[1] };
    }
  } catch {
    // Falls through to the error below.
  }
  throw new RepositoryError("invalid_cursor");
}

/** In-memory double of the memory repository with the same observable behavior as the SQLite one. */
export function createInMemoryMemoryRepository(deps: MemoryRepositoryDeps): MemoryRepository {
  const rows = new Map<string, Row>();
  const events: (MemoryEvent & { readonly seq: number })[] = [];
  let nextSeq = 0;
  const nowIso = (): string => deps.clock.now().toISOString();

  function record(
    memoryId: string,
    kind: MemoryEvent["kind"],
    actor: MemoryActor,
    change: {
      from: MemoryReviewStatus | null;
      to: MemoryReviewStatus | null;
      hash: string | null;
      previousHash: string | null;
    },
  ): void {
    nextSeq += 1;
    events.push({
      seq: nextSeq,
      memoryId,
      kind,
      actor,
      fromStatus: change.from,
      toStatus: change.to,
      contentHash: change.hash,
      previousContentHash: change.previousHash,
      at: nowIso(),
    });
  }

  function existing(id: string): Row {
    const row = rows.get(id);
    if (row === undefined) throw new MemoryRecordError("memory_not_found");
    return row;
  }

  function assertContent(content: string): void {
    // Repositories take text that `normalizeMemoryContent` already produced; anything else is a bug.
    if (normalizeMemoryContent(content) !== content) throw new MemoryRecordError("invalid_memory");
  }

  function duplicateOf(matchKey: string, exceptId?: string): boolean {
    return [...rows.values()].some(
      (row) =>
        row.matchKey === matchKey &&
        row.record.reviewStatus !== "rejected" &&
        row.record.id !== exceptId,
    );
  }

  const newestFirst = (first: Row, second: Row): number =>
    first.record.createdAt === second.record.createdAt
      ? second.record.id.localeCompare(first.record.id)
      : second.record.createdAt.localeCompare(first.record.createdAt);

  function matching(accepts: (have: Set<string>) => boolean, limit: number): MemorySearchHit[] {
    return [...rows.values()]
      .filter((row) => row.record.reviewStatus === "confirmed")
      .filter((row) => accepts(tokens(row.record.content)))
      .sort(newestFirst)
      .slice(0, limit)
      .map((row) => ({
        id: row.record.id,
        content: row.record.content,
        category: row.record.category,
        origin: row.record.origin,
        createdAt: row.record.createdAt,
        updatedAt: row.record.updatedAt,
        score: 1,
      }));
  }

  return {
    create(input: NewMemory) {
      assertContent(input.content);
      if (
        !MEMORY_CATEGORIES.includes(input.category) ||
        !MEMORY_ORIGINS.includes(input.origin) ||
        !MEMORY_SOURCE_TYPES.includes(input.source.type) ||
        input.source.ref === "" ||
        (input.source.type === "message") !== (input.source.conversationId !== null)
      ) {
        throw new MemoryRecordError("invalid_memory");
      }
      const matchKey = memoryMatchKey(input.content);
      if (matchKey === "") throw new MemoryRecordError("invalid_memory");
      if (duplicateOf(matchKey)) throw new MemoryRecordError("duplicate_memory");
      const now = nowIso();
      const defaults = provenanceDefaults(input.origin);
      const created: MemoryRecord = {
        id: deps.ids.next("mem"),
        content: input.content,
        category: input.category,
        origin: input.origin,
        confidence: defaults.confidence,
        reviewStatus: defaults.reviewStatus,
        source: { ...input.source },
        createdAt: now,
        updatedAt: now,
      };
      nextSeq += 1;
      rows.set(created.id, { record: created, matchKey, seq: nextSeq });
      record(created.id, "created", input.actor, {
        from: null,
        to: created.reviewStatus,
        hash: deps.hashContent(created.content),
        previousHash: null,
      });
      return created;
    },

    get: (id) => rows.get(id)?.record ?? null,

    list(filter: MemoryListFilter, request: PageRequest): Page<MemoryRecord> {
      const limit = resolvePageLimit(request.limit);
      const after = request.cursor === undefined ? undefined : decodeCursor(request.cursor);
      const matching = [...rows.values()]
        .filter((row) =>
          filter.status === undefined
            ? row.record.reviewStatus !== "rejected"
            : row.record.reviewStatus === filter.status,
        )
        .filter((row) => filter.category === undefined || row.record.category === filter.category)
        .sort(newestFirst)
        .filter(
          (row) =>
            after === undefined ||
            row.record.createdAt < after.createdAt ||
            (row.record.createdAt === after.createdAt && row.record.id < after.id),
        );
      const items = matching.slice(0, limit).map((row) => row.record);
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          matching.length > limit && last !== undefined
            ? encodeCursor(last.createdAt, last.id)
            : null,
      };
    },

    findIdentical(content) {
      const key = memoryMatchKey(content);
      const matches = [...rows.values()].filter((row) => row.matchKey === key).sort(newestFirst);
      return (
        (matches.find((row) => row.record.reviewStatus !== "rejected") ?? matches[0])?.record ??
        null
      );
    },

    edit(id, patch, actor) {
      const row = existing(id);
      const current = row.record;
      const contentChanged = patch.content !== undefined && patch.content !== current.content;
      const categoryChanged = patch.category !== undefined && patch.category !== current.category;
      if (patch.category !== undefined && !MEMORY_CATEGORIES.includes(patch.category)) {
        throw new MemoryRecordError("invalid_memory");
      }
      if (patch.content !== undefined) assertContent(patch.content);
      if (!contentChanged && !categoryChanged) throw new MemoryRecordError("invalid_memory");
      const matchKey = contentChanged ? memoryMatchKey(patch.content ?? "") : row.matchKey;
      if (matchKey === "") throw new MemoryRecordError("invalid_memory");
      if (contentChanged && duplicateOf(matchKey, id)) {
        throw new MemoryRecordError("duplicate_memory");
      }
      const status = contentChanged
        ? statusAfterEdit(current.reviewStatus, actor)
        : current.reviewStatus;
      const updated: MemoryRecord = {
        ...current,
        content: patch.content ?? current.content,
        category: patch.category ?? current.category,
        reviewStatus: status,
        updatedAt: nowIso(),
      };
      rows.set(id, { record: updated, matchKey, seq: row.seq });
      record(id, "edited", actor, {
        from: current.reviewStatus,
        to: status,
        hash: deps.hashContent(updated.content),
        previousHash: deps.hashContent(current.content),
      });
      return updated;
    },

    setReviewStatus(id, next, actor) {
      const row = existing(id);
      const current = row.record;
      if (!isAllowedReviewTransition(current.reviewStatus, next)) {
        throw new MemoryRecordError("invalid_transition");
      }
      if (next === "confirmed" && duplicateOf(row.matchKey, id)) {
        throw new MemoryRecordError("duplicate_memory");
      }
      const updated: MemoryRecord = { ...current, reviewStatus: next, updatedAt: nowIso() };
      rows.set(id, { ...row, record: updated });
      record(id, next === "confirmed" ? "confirmed" : "rejected", actor, {
        from: current.reviewStatus,
        to: next,
        hash: deps.hashContent(current.content),
        previousHash: null,
      });
      return updated;
    },

    delete(id, actor) {
      const row = existing(id);
      rows.delete(id);
      record(id, "deleted", actor, {
        from: row.record.reviewStatus,
        to: null,
        hash: deps.hashContent(row.record.content),
        previousHash: null,
      });
    },

    search(terms, limit): readonly MemorySearchHit[] {
      if (terms.length === 0 || limit < 1) return [];
      const wanted = terms.map((term) => [...tokens(term)]).flat();
      return matching((have) => wanted.every((term) => have.has(term)), limit);
    },

    searchAny(terms, limit): readonly MemorySearchHit[] {
      if (terms.length === 0 || limit < 1) return [];
      const wanted = terms.map((term) => [...tokens(term)]).flat();
      return matching((have) => wanted.some((term) => have.has(term)), limit);
    },

    hasConfirmed(): boolean {
      return [...rows.values()].some((row) => row.record.reviewStatus === "confirmed");
    },

    countByStatus(): MemoryStatusCounts {
      const counts = { pending_review: 0, confirmed: 0, rejected: 0 };
      for (const row of rows.values()) counts[row.record.reviewStatus] += 1;
      return counts;
    },

    listEvents(memoryId) {
      return events
        .filter((event) => event.memoryId === memoryId)
        .map((event) => ({
          memoryId: event.memoryId,
          kind: event.kind,
          actor: event.actor,
          fromStatus: event.fromStatus,
          toStatus: event.toStatus,
          contentHash: event.contentHash,
          previousContentHash: event.previousContentHash,
          at: event.at,
        }));
    },
  };
}
