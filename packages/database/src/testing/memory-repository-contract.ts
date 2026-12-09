import {
  MAX_MEMORY_CONTENT_CHARS,
  MemoryRecordError,
  RepositoryError,
  type MemoryRecord,
  type MemoryRepository,
  type MemoryRepositoryDeps,
  type NewMemory,
} from "@anton/domain";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestClock, createTestIds } from "./chat-repository-contract.js";

const HOSTILE = "Zebrafish-contract-marker";

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function createMemoryTestDeps(): MemoryRepositoryDeps & {
  readonly clock: ReturnType<typeof createTestClock>;
} {
  return { clock: createTestClock(), ids: createTestIds(), hashContent: sha256 };
}

function codeOf(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    if (error instanceof MemoryRecordError || error instanceof RepositoryError) return error.code;
    throw error;
  }
  return undefined;
}

const source = (n: number) =>
  ({ type: "message", ref: `msg_${String(n)}`, conversationId: "conv_1" }) as const;

function input(content: string, overrides: Partial<NewMemory> = {}): NewMemory {
  return {
    content,
    category: "semantic",
    origin: "direct_user_statement",
    source: source(1),
    actor: "tool",
    ...overrides,
  };
}

/** The same behavior for every implementation of MemoryRepository. */
export function runMemoryRepositoryContract(
  name: string,
  create: (deps: ReturnType<typeof createMemoryTestDeps>) => MemoryRepository,
): void {
  function setup() {
    const deps = createMemoryTestDeps();
    return { deps, repo: create(deps) };
  }

  describe(`MemoryRepository contract (${name})`, () => {
    it("derives status and confidence from the origin, never from the caller", () => {
      const { repo } = setup();
      const direct = repo.create(input("I prefer dark mode"));
      const inferred = repo.create(
        input("Likes tea", {
          origin: "model_inference",
          source: { type: "conversation", ref: "conv_1", conversationId: null },
        }),
      );
      const imported = repo.create(
        input("Birthday in May", {
          origin: "imported",
          source: { type: "note", ref: "People/Anna.md", conversationId: null },
        }),
      );
      expect([direct, inferred, imported].map((m) => [m.reviewStatus, m.confidence])).toEqual([
        ["confirmed", "high"],
        ["pending_review", "low"],
        ["pending_review", "medium"],
      ]);
      expect(direct.id).toMatch(/^mem_/);
      expect(direct.source).toEqual(source(1));
    });

    it("rejects invalid input with invalid_memory", () => {
      const { repo } = setup();
      expect(codeOf(() => repo.create(input("ab")))).toBe("invalid_memory");
      expect(codeOf(() => repo.create(input("x".repeat(MAX_MEMORY_CONTENT_CHARS + 1))))).toBe(
        "invalid_memory",
      );
      expect(codeOf(() => repo.create(input("fine text", { category: "other" as never })))).toBe(
        "invalid_memory",
      );
      expect(codeOf(() => repo.create(input("fine text", { origin: "confirmed" as never })))).toBe(
        "invalid_memory",
      );
    });

    it("refuses an identical non-rejected memory, ignoring case and trailing punctuation", () => {
      const { repo } = setup();
      repo.create(input("I prefer dark mode."));
      expect(codeOf(() => repo.create(input("i prefer DARK mode!")))).toBe("duplicate_memory");
      expect(repo.findIdentical("I PREFER DARK MODE")?.content).toBe("I prefer dark mode.");
    });

    it("lets the user say a rejected memory again", () => {
      const { repo } = setup();
      const first = repo.create(input("I prefer dark mode"));
      repo.setReviewStatus(first.id, "rejected", "user");
      const again = repo.create(input("I prefer dark mode"));
      expect(again.id).not.toBe(first.id);
      expect(repo.findIdentical("I prefer dark mode")?.id).toBe(again.id);
    });

    it("lists newest first, hides rejected by default and filters", () => {
      const { repo, deps } = setup();
      const ids: string[] = [];
      for (const text of ["alpha one", "beta two", "gamma three"]) {
        deps.clock.tick();
        ids.push(
          repo.create(input(text, { category: text === "beta two" ? "episodic" : "semantic" })).id,
        );
      }
      repo.setReviewStatus(ids[0] ?? "", "rejected", "user");
      expect(repo.list({}, {}).items.map((m) => m.id)).toEqual([ids[2], ids[1]]);
      expect(repo.list({ status: "rejected" }, {}).items.map((m) => m.id)).toEqual([ids[0]]);
      expect(repo.list({ category: "episodic" }, {}).items.map((m) => m.id)).toEqual([ids[1]]);
    });

    it("pages with an opaque cursor and refuses a bad one or a bad limit", () => {
      const { repo, deps } = setup();
      for (const text of ["one aaa", "two bbb", "three ccc", "four ddd", "five eee"]) {
        deps.clock.tick();
        repo.create(input(text));
      }
      const first = repo.list({}, { limit: 2 });
      expect(first.items).toHaveLength(2);
      expect(first.nextCursor).not.toBeNull();
      const second = repo.list({}, { limit: 2, cursor: first.nextCursor ?? "" });
      const third = repo.list({}, { limit: 2, cursor: second.nextCursor ?? "" });
      expect([...first.items, ...second.items, ...third.items]).toHaveLength(5);
      expect(third.nextCursor).toBeNull();
      expect(codeOf(() => repo.list({}, { cursor: "garbage!" }))).toBe("invalid_cursor");
      expect(codeOf(() => repo.list({}, { limit: 0 }))).toBe("invalid_page_limit");
      expect(codeOf(() => repo.list({}, { limit: 201 }))).toBe("invalid_page_limit");
    });

    it("applies the review transition table", () => {
      const { repo } = setup();
      const pending = repo.create(input("pending thing", { origin: "model_inference" }));
      expect(repo.setReviewStatus(pending.id, "confirmed", "user").reviewStatus).toBe("confirmed");
      expect(codeOf(() => repo.setReviewStatus(pending.id, "pending_review", "user"))).toBe(
        "invalid_transition",
      );
      expect(codeOf(() => repo.setReviewStatus(pending.id, "confirmed", "user"))).toBe(
        "invalid_transition",
      );
      expect(repo.setReviewStatus(pending.id, "rejected", "user").reviewStatus).toBe("rejected");
      expect(repo.setReviewStatus(pending.id, "confirmed", "user").reviewStatus).toBe("confirmed");
      expect(codeOf(() => repo.setReviewStatus("mem_missing", "confirmed", "user"))).toBe(
        "memory_not_found",
      );
    });

    it("refuses to confirm a memory when an identical live one exists", () => {
      const { repo } = setup();
      const first = repo.create(input("I prefer dark mode"));
      repo.setReviewStatus(first.id, "rejected", "user");
      repo.create(input("I prefer dark mode"));
      expect(codeOf(() => repo.setReviewStatus(first.id, "confirmed", "user"))).toBe(
        "duplicate_memory",
      );
    });

    it("keeps confirmation after the user's edit and resets it after any other actor's edit", () => {
      const { repo } = setup();
      const a = repo.create(input("I live in Berlin"));
      expect(repo.edit(a.id, { content: "I live in Hamburg" }, "user").reviewStatus).toBe(
        "confirmed",
      );
      expect(repo.edit(a.id, { content: "I live in Bremen" }, "tool").reviewStatus).toBe(
        "pending_review",
      );
      // A category-only edit never changes the review status.
      const b = repo.create(input("I like jazz"));
      expect(repo.edit(b.id, { category: "episodic" }, "tool").reviewStatus).toBe("confirmed");
    });

    it("refuses an empty, unchanged or colliding edit", () => {
      const { repo } = setup();
      const a = repo.create(input("I like jazz"));
      repo.create(input("I like blues"));
      expect(codeOf(() => repo.edit(a.id, {}, "user"))).toBe("invalid_memory");
      expect(codeOf(() => repo.edit(a.id, { content: "I like jazz" }, "user"))).toBe(
        "invalid_memory",
      );
      expect(codeOf(() => repo.edit(a.id, { content: "i like BLUES." }, "user"))).toBe(
        "duplicate_memory",
      );
      expect(codeOf(() => repo.edit("mem_missing", { content: "something new" }, "user"))).toBe(
        "memory_not_found",
      );
    });

    it("records an audit trail with hashes and never the text", () => {
      const { repo } = setup();
      const a = repo.create(input(`I like ${HOSTILE}`));
      repo.edit(a.id, { content: `I love ${HOSTILE}` }, "user");
      repo.setReviewStatus(a.id, "rejected", "user");
      repo.delete(a.id, "user");
      const events = repo.listEvents(a.id);
      expect(events.map((e) => [e.kind, e.actor, e.fromStatus, e.toStatus])).toEqual([
        ["created", "tool", null, "confirmed"],
        ["edited", "user", "confirmed", "confirmed"],
        ["rejected", "user", "confirmed", "rejected"],
        ["deleted", "user", "rejected", null],
      ]);
      expect(events[1]?.previousContentHash).toBe(sha256(`I like ${HOSTILE}`));
      expect(events[1]?.contentHash).toBe(sha256(`I love ${HOSTILE}`));
      expect(JSON.stringify(events)).not.toContain(HOSTILE);
    });

    it("searches confirmed memories only and never a pending, rejected or deleted one", () => {
      const { repo } = setup();
      const confirmed = repo.create(input("My favourite fruit is quince"));
      const pending = repo.create(input("Quince jam is also liked", { origin: "model_inference" }));
      const rejected = repo.create(input("Quince tree in the garden"));
      repo.setReviewStatus(rejected.id, "rejected", "user");
      expect(repo.search(["quince"], 10).map((hit) => hit.id)).toEqual([confirmed.id]);
      // Confirming makes it findable, and an edit that resets it hides it again.
      repo.setReviewStatus(pending.id, "confirmed", "user");
      expect(repo.search(["quince"], 10)).toHaveLength(2);
      repo.edit(pending.id, { content: "Quince jam is liked a lot" }, "tool");
      expect(repo.search(["quince"], 10).map((hit) => hit.id)).toEqual([confirmed.id]);
      repo.delete(confirmed.id, "user");
      expect(repo.search(["quince"], 10)).toEqual([]);
      expect(repo.get(confirmed.id)).toBeNull();
    });

    // Compare SETS only: the fake orders newest first, SQLite by bm25.
    it("searchAny accepts any term, hides non-confirmed memories and reports the update time", () => {
      const { repo } = setup();
      const both = repo.create(input("Tea with honey in the evening"));
      const one = repo.create(input("Coffee without sugar"));
      const pending = repo.create(input("Tea and coffee at night", { origin: "model_inference" }));
      expect(
        repo
          .searchAny(["tea", "coffee"], 10)
          .map((hit) => hit.id)
          .sort(),
      ).toEqual([both.id, one.id].sort());
      expect(repo.searchAny(["tea", "coffee"], 10).map((hit) => hit.id)).not.toContain(pending.id);
      expect(repo.search(["tea", "coffee"], 10)).toEqual([]);
      expect(repo.searchAny(["tea"], 10)[0]?.updatedAt).toBe(both.updatedAt);
      expect(repo.searchAny([], 10)).toEqual([]);
      expect(repo.searchAny(["tea"], 0)).toEqual([]);
      // Quoted like `search`: syntax in a term is plain text, never an operator.
      expect(repo.searchAny(["NEAR(a b)", "*", 'x" OR "y'], 10)).toEqual([]);
      repo.delete(both.id, "user");
      expect(repo.searchAny(["tea"], 10)).toEqual([]);
    });

    it("folds marks on Latin letters only, like the index (Cyrillic ё and й stay distinct)", () => {
      const { repo } = setup();
      const cafe = repo.create(input("Ein Café am Fluss"));
      const beet = repo.create(input("Свёкла и йод"));
      expect(repo.search(["cafe"], 10).map((hit) => hit.id)).toEqual([cafe.id]);
      expect(repo.search(["свёкла"], 10).map((hit) => hit.id)).toEqual([beet.id]);
      expect(repo.search(["свекла"], 10)).toEqual([]);
      expect(repo.search(["иод"], 10)).toEqual([]);
      expect(repo.searchAny(["свекла", "йод"], 10).map((hit) => hit.id)).toEqual([beet.id]);
    });

    it("reports whether a confirmed memory exists", () => {
      const { repo } = setup();
      expect(repo.hasConfirmed()).toBe(false);
      const pending = repo.create(input("Only inferred", { origin: "model_inference" }));
      expect(repo.hasConfirmed()).toBe(false);
      repo.setReviewStatus(pending.id, "confirmed", "user");
      expect(repo.hasConfirmed()).toBe(true);
      repo.delete(pending.id, "user");
      expect(repo.hasConfirmed()).toBe(false);
    });

    it("finds an edited memory by its new text only, and requires every term", () => {
      const { repo } = setup();
      const a = repo.create(input("I drink coffee in the morning"));
      repo.edit(a.id, { content: "I drink tea in the evening" }, "user");
      expect(repo.search(["coffee"], 10)).toEqual([]);
      expect(repo.search(["tea", "evening"], 10)).toHaveLength(1);
      expect(repo.search(["tea", "morning"], 10)).toEqual([]);
      expect(repo.search([], 10)).toEqual([]);
    });

    it("counts code points like SQLite does, and refuses NUL and non-normalized text", () => {
      const { repo } = setup();
      expect(codeOf(() => repo.create(input("\u{1F600}a")))).toBe("invalid_memory");
      expect(repo.create(input("\u{1F600}ab")).content).toBe("\u{1F600}ab");
      expect(repo.create(input("\u{1F600}".repeat(MAX_MEMORY_CONTENT_CHARS))).content).toHaveLength(
        MAX_MEMORY_CONTENT_CHARS * 2,
      );
      expect(
        codeOf(() => repo.create(input("\u{1F600}".repeat(MAX_MEMORY_CONTENT_CHARS + 1)))),
      ).toBe("invalid_memory");
      expect(codeOf(() => repo.create(input("ab\0cd")))).toBe("invalid_memory");
      expect(codeOf(() => repo.create(input("two  spaces")))).toBe("invalid_memory");
      expect(codeOf(() => repo.create(input("...")))).toBe("invalid_memory");
    });

    it("stores a case-expanded key without error", () => {
      const { repo } = setup();
      const text = "\u0130".repeat(600);
      expect(repo.create(input(text)).content).toBe(text);
      expect(repo.findIdentical(text)?.content).toBe(text);
    });

    it("refuses to edit a rejected memory into a copy of an ACTIVE one, in both implementations", () => {
      const { repo } = setup();
      const rejected = repo.create(input("I like jazz"));
      repo.setReviewStatus(rejected.id, "rejected", "user");
      repo.create(input("I like blues"));
      expect(codeOf(() => repo.edit(rejected.id, { content: "i like BLUES" }, "user"))).toBe(
        "duplicate_memory",
      );
      // Into a copy of another REJECTED memory it is fine.
      const other = repo.create(input("I like funk"));
      repo.setReviewStatus(other.id, "rejected", "user");
      expect(repo.edit(rejected.id, { content: "I like funk" }, "user").content).toBe(
        "I like funk",
      );
    });

    it("counts by status", () => {
      const { repo } = setup();
      repo.create(input("one confirmed"));
      repo.create(input("one pending", { origin: "model_inference" }));
      expect(repo.countByStatus()).toEqual({ pending_review: 1, confirmed: 1, rejected: 0 });
    });

    it("returns memory_not_found for delete of an unknown id", () => {
      const { repo } = setup();
      expect(
        codeOf(() => {
          repo.delete("mem_missing", "user");
        }),
      ).toBe("memory_not_found");
    });
  });
}

export type { MemoryRecord };
