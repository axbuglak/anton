import { describe, expect, it } from "vitest";
import { userMessage, assistantMessage, toolResultMessage } from "./messages.js";
import {
  ALWAYS_DENIED_MEMORY_TOPICS,
  DEFAULT_DENIED_MEMORY_TOPICS,
  MAX_MEMORY_CONTENT_CHARS,
  MEMORY_ACTORS,
  MEMORY_ORIGINS,
  MEMORY_REVIEW_STATUSES,
  MEMORY_TOPICS,
  REVIEW_TRANSITIONS,
  isAllowedReviewTransition,
  isTopicDenied,
  memoryMatchKey,
  memoryTextLength,
  textAfterRememberCue,
  normalizeMemoryContent,
  provenanceDefaults,
  quotesUserStatement,
  statusAfterEdit,
} from "./memory-record.js";
import type { StoredMessage } from "./stored-message.js";

function stored(
  message: StoredMessage["message"],
  overrides: Partial<StoredMessage> = {},
): StoredMessage {
  return {
    id: "msg_1",
    conversationId: "conv_1",
    sequence: 1,
    message,
    status: "complete",
    providerMetadata: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("provenanceDefaults (the one origin rule)", () => {
  it.each([
    ["direct_user_statement", "confirmed", "high"],
    ["imported", "pending_review", "medium"],
    ["model_inference", "pending_review", "low"],
  ] as const)("%s gives %s with confidence %s", (origin, status, confidence) => {
    expect(provenanceDefaults(origin)).toEqual({ reviewStatus: status, confidence });
  });

  it("covers every origin, and only a direct statement is confirmed", () => {
    const confirmed = MEMORY_ORIGINS.filter(
      (origin) => provenanceDefaults(origin).reviewStatus === "confirmed",
    );
    expect(confirmed).toEqual(["direct_user_statement"]);
  });
});

describe("review transitions", () => {
  it("covers every pair exactly as the table says", () => {
    for (const from of MEMORY_REVIEW_STATUSES) {
      for (const to of MEMORY_REVIEW_STATUSES) {
        expect(isAllowedReviewTransition(from, to)).toBe(REVIEW_TRANSITIONS[from].includes(to));
      }
    }
  });

  it("never goes back to pending_review and never stays in place", () => {
    for (const from of MEMORY_REVIEW_STATUSES) {
      expect(isAllowedReviewTransition(from, "pending_review")).toBe(false);
      expect(isAllowedReviewTransition(from, from)).toBe(false);
    }
    expect(isAllowedReviewTransition("rejected", "confirmed")).toBe(true);
  });
});

describe("statusAfterEdit", () => {
  it.each([
    ["confirmed", "user", "confirmed"],
    ["confirmed", "tool", "pending_review"],
    ["confirmed", "system", "pending_review"],
    ["pending_review", "user", "pending_review"],
    ["pending_review", "tool", "pending_review"],
    ["rejected", "user", "rejected"],
    ["rejected", "tool", "rejected"],
  ] as const)("%s edited by %s becomes %s", (current, actor, expected) => {
    expect(statusAfterEdit(current, actor)).toBe(expected);
  });

  it("is defined for every actor", () => {
    for (const actor of MEMORY_ACTORS) expect(statusAfterEdit("confirmed", actor)).toBeDefined();
  });
});

describe("isTopicDenied", () => {
  const defaults = new Set(DEFAULT_DENIED_MEMORY_TOPICS);

  it("denies the default sensitive topics and allows general and location", () => {
    for (const topic of MEMORY_TOPICS) {
      expect(isTopicDenied(topic, defaults)).toBe(topic !== "general" && topic !== "location");
    }
  });

  it("denies credentials even when the configured list is empty", () => {
    expect(ALWAYS_DENIED_MEMORY_TOPICS).toContain("credentials");
    expect(isTopicDenied("credentials", new Set())).toBe(true);
    expect(isTopicDenied("health", new Set())).toBe(false);
  });
});

describe("normalizeMemoryContent", () => {
  it("collapses whitespace and normalizes to NFC", () => {
    expect(normalizeMemoryContent("  I   like\n tea ")).toBe("I like tea");
    expect(normalizeMemoryContent("Café ok")).toBe("Café ok");
  });

  it.each([
    ["too short", "ab"],
    ["too long", "x".repeat(MAX_MEMORY_CONTENT_CHARS + 1)],
    ["a zero width space", "I like​ tea"],
    ["a bidi override", "I like ‮tea"],
    ["a NUL", "I like\0 tea"],
    ["a lone surrogate", "I like \ud800 tea"],
    ["blank", "     "],
  ])("refuses %s", (_name, text) => {
    expect(normalizeMemoryContent(text)).toBeNull();
  });

  it("accepts the maximum length", () => {
    expect(normalizeMemoryContent("x".repeat(MAX_MEMORY_CONTENT_CHARS))).not.toBeNull();
  });
});

describe("memoryMatchKey", () => {
  it("ignores case, spacing, quotes and trailing punctuation", () => {
    expect(memoryMatchKey('  "I Prefer   Dark Mode!" ')).toBe("i prefer dark mode");
    expect(memoryMatchKey("I prefer dark mode.")).toBe(memoryMatchKey("i prefer dark mode"));
  });
});

describe("quotesUserStatement", () => {
  const user = (text: string, overrides: Partial<StoredMessage> = {}) =>
    stored(userMessage(text), overrides);

  it.each([
    ["EN cue and connector", "Remember that I prefer dark mode", "I prefer dark mode"],
    ["EN please and colon", "Please remember: I prefer dark mode", "I prefer dark mode"],
    ["EN keep in mind", "Keep in mind that I am vegan", "I am vegan"],
    ["EN dont forget", "Don't forget I like tea", "I like tea"],
    ["EN case and trailing dot", "REMEMBER that I prefer dark mode.", "i prefer dark mode"],
    ["DE merk dir", "Merk dir, dass ich Tee mag", "ich Tee mag"],
    ["DE bitte", "Bitte merke dir: ich bin Vegetarier", "ich bin Vegetarier"],
    ["RU zapomni", "Запомни, что я живу в Киеве", "я живу в Киеве"],
    ["RU bez connector", "Запомни: я люблю чай", "я люблю чай"],
    ["UK zapamyataj", "Запам'ятай, що я люблю каву", "я люблю каву"],
    ["UK pamyataj", "Пам'ятай що я з Харкова", "я з Харкова"],
    ["decimals stay whole", "Remember that I weigh 3.5 kg", "I weigh 3.5 kg"],
    ["abbreviation stays whole", "Remember that Dr. Smith is my doctor", "Dr. Smith is my doctor"],
  ])("confirms %s", (_name, text, content) => {
    expect(quotesUserStatement(user(text), "conv_1", content)).toBe(true);
  });

  it.each([
    ["no cue at all", "I live in Berlin", "I live in Berlin"],
    ["cue is a prefix of a word: Notebooks", "Notebooks are expensive", "books are expensive"],
    ["Noted", "Noted that I like tea", "ed that I like tea"],
    ["Notes", "Notes about tea", "about tea"],
    ["Remembering", "Remembering my childhood was nice", "ing my childhood was nice"],
    ["Remembered", "Remembered nothing", "ed nothing"],
    ["Remembered, full", "Remembered nothing", "Remembered nothing"],
    ["RU Zapomnit", "Запомнить чай", "ть чай"],
    ["RU Zapomnil", "Запомнил чай", "л чай"],
    ["DE merkwuerdig", "Merkwürdig ist das", "würdig ist das"],
    ["UK prefix", "Запам'ятати каву", "ти каву"],
    ["negation first", "Do not remember that I like tea", "I like tea"],
    ["never said", "I never said remember that I like tea", "I like tea"],
    ["quote", "He said: remember that I like tea", "I like tea"],
    ["cue not first", "Hello. Remember that I like tea", "I like tea"],
    ["content is only a fragment", "Remember that I like tea and coffee", "I like tea"],
    ["content is longer than the statement", "Remember that I like tea", "I like tea and coffee"],
    ["question with mark", "Remember that I like tea?", "I like tea"],
    ["question word", "Remember what I like", "what I like"],
    ["too short content", "Remember that ab", "ab"],
    ["long paste", `Remember that ${"x ".repeat(300)}`, "x ".repeat(300)],
    ["three lines", "Remember that I like tea\nline two\nline three", "I like tea"],
    [
      "multi-line email with cue on a later line",
      "From: a\nRemember that I like tea",
      "I like tea",
    ],
  ])("does not confirm %s", (_name, text, content) => {
    expect(quotesUserStatement(user(text), "conv_1", content)).toBe(false);
  });

  it("refuses an absent message, another conversation, wrong roles and unfinished messages", () => {
    const text = "Remember that I prefer dark mode";
    const content = "I prefer dark mode";
    expect(quotesUserStatement(undefined, "conv_1", content)).toBe(false);
    expect(quotesUserStatement(user(text, { conversationId: "conv_2" }), "conv_1", content)).toBe(
      false,
    );
    expect(quotesUserStatement(stored(assistantMessage(text)), "conv_1", content)).toBe(false);
    expect(
      quotesUserStatement(stored(toolResultMessage("call_1", text, false)), "conv_1", content),
    ).toBe(false);
    expect(quotesUserStatement(user(text, { status: "streaming" }), "conv_1", content)).toBe(false);
    expect(quotesUserStatement(user(text, { status: "failed" }), "conv_1", content)).toBe(false);
  });

  it("property: when it confirms, the content equals the text after a cue at the message start", () => {
    // Deterministic pseudo-random generator, so a failure reproduces.
    let seed = 12345;
    const random = (): number => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const words = [
      "remember",
      "that",
      "I",
      "like",
      "tea",
      "Notebooks",
      "note",
      "Запомни",
      "что",
      "merk",
      "dir",
      "dass",
      "3.5",
      "kg",
      "Dr.",
      "not",
      "?",
      ".",
      ":",
      "\n",
      "please",
      "Bitte",
    ];
    const pick = (): string => words[Math.floor(random() * words.length)] ?? "x";
    for (let round = 0; round < 3000; round += 1) {
      const text = Array.from({ length: 1 + Math.floor(random() * 9) }, pick).join(
        random() < 0.8 ? " " : "",
      );
      const start = Math.floor(random() * text.length);
      const end = start + Math.floor(random() * (text.length - start + 1));
      const content = text.slice(start, end);
      if (!quotesUserStatement(user(text), "conv_1", content)) continue;
      const rest = textAfterRememberCue(text);
      expect(rest).not.toBeNull();
      expect(memoryMatchKey(rest ?? "")).toBe(memoryMatchKey(content));
      // And the cue is at the very start: nothing but an optional "please" precedes it.
      expect(text.trim().toLowerCase()).toMatch(
        /^(?:(?:please|bitte)[\s,]+)?(?:remember|keep|don|merk|vergiss|note|запомни|запиши|не|запам|пам)/u,
      );
    }
  });
});

describe("bounded work on hostile input", () => {
  const BIG = 100_000;
  const timed = (action: () => unknown): number => {
    const started = Date.now();
    action();
    return Date.now() - started;
  };

  it.each([
    ["commas", ",".repeat(BIG)],
    ["dots then x", `${".".repeat(BIG)}x`],
    ["quotes then x", `${'"'.repeat(BIG)}x`],
    ["spaces then x", `${" ".repeat(BIG)}x`],
    ["letters", "a".repeat(BIG)],
  ])("memoryMatchKey and normalizeMemoryContent stay fast on %s", (_name, text) => {
    expect(timed(() => memoryMatchKey(text))).toBeLessThan(1000);
    expect(timed(() => normalizeMemoryContent(text))).toBeLessThan(1000);
    expect(
      timed(() =>
        quotesUserStatement(stored(userMessage(`Remember that ${text}`)), "conv_1", text),
      ),
    ).toBeLessThan(1000);
  });

  it("counts code points, refuses NUL, and keeps a case-expanded key within 2000", () => {
    expect(memoryTextLength("😀a")).toBe(2);
    expect(normalizeMemoryContent("😀a")).toBeNull();
    expect(normalizeMemoryContent("😀ab")).toBe("😀ab");
    expect(normalizeMemoryContent("ab\0cd")).toBeNull();
    expect(normalizeMemoryContent("😀".repeat(MAX_MEMORY_CONTENT_CHARS))).not.toBeNull();
    expect(normalizeMemoryContent("😀".repeat(MAX_MEMORY_CONTENT_CHARS + 1))).toBeNull();
    expect(memoryMatchKey("İ".repeat(600)).length).toBeLessThanOrEqual(2000);
  });
});
