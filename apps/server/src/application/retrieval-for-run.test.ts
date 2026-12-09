import { assistantMessage, systemMessage, userMessage } from "@anton/domain";
import type { Conversation, Message, RetrievalItem, StoredMessage } from "@anton/domain";
import { describe, expect, it } from "vitest";
import {
  QUERY_EARLIER_USER_MESSAGES,
  buildRetrievalQuery,
  isRetrievalActive,
  retrieveForRun,
  toRunSources,
} from "./retrieval-for-run.js";
import type { RetrievalSettings } from "./retrieval-for-run.js";

let sequence = 0;
function row(message: Message, status: StoredMessage["status"] = "complete"): StoredMessage {
  sequence += 1;
  return {
    id: `msg_${String(sequence)}`,
    conversationId: "conv_1",
    sequence,
    message,
    status,
    providerMetadata: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function conversation(retrievalEnabled: boolean | null): Conversation {
  return {
    id: "conv_1",
    title: "t",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    retrievalEnabled,
  };
}

const ITEM: RetrievalItem = {
  sourceType: "note",
  sourceRef: "A.md",
  title: "A",
  headingPath: "A > B",
  text: "body",
  trust: "user-authored note",
  timestamp: "2026-01-01T00:00:00.000Z",
  score: 1,
  chunkId: "chk_1",
  contentHash: "f".repeat(64),
};

function settings(enabledByDefault: boolean, found: RetrievalItem[] = [ITEM]): RetrievalSettings {
  return {
    retriever: { retrieve: () => found },
    isEnabledByDefault: () => enabledByDefault,
    budgetShare: 0.15,
    maxItems: 5,
  };
}

describe("buildRetrievalQuery", () => {
  it("uses the latest user message first, then earlier user messages only", () => {
    const history = [
      row(userMessage("first question")),
      row(assistantMessage("ASSISTANT-WORDS from a retrieved note")),
      row({ role: "tool", toolCallId: "c1", content: "TOOL-RESULT", isError: false }),
      row(systemMessage("SYSTEM-ROW")),
      row(userMessage("second question")),
      row(assistantMessage("another ASSISTANT-WORDS")),
      row(userMessage("third question")),
      row(userMessage("latest question")),
    ];

    const query = buildRetrievalQuery(history);

    expect(query).toBe("latest question third question second question");
    expect(query).not.toContain("ASSISTANT-WORDS");
    expect(query).not.toContain("TOOL-RESULT");
    expect(query).not.toContain("SYSTEM-ROW");
    expect(query).not.toContain("first question");
    expect(QUERY_EARLIER_USER_MESSAGES).toBe(2);
  });

  it("cuts each user message to a bounded length", () => {
    const query = buildRetrievalQuery([row(userMessage("x".repeat(5_000)))]);

    expect(query.length).toBeLessThanOrEqual(500);
  });
});

describe("isRetrievalActive", () => {
  it("lets the conversation win, and follows the default when it has no choice", () => {
    expect(isRetrievalActive(settings(true), conversation(null))).toBe(true);
    expect(isRetrievalActive(settings(false), conversation(null))).toBe(false);
    expect(isRetrievalActive(settings(true), conversation(false))).toBe(false);
    expect(isRetrievalActive(settings(false), conversation(true))).toBe(true);
    expect(isRetrievalActive(undefined, conversation(true))).toBe(false);
  });
});

describe("retrieveForRun", () => {
  it("maps the items with a closed trust value and a label", () => {
    const result = retrieveForRun(settings(true), [row(userMessage("q"))]);

    expect(result.searched).toBe(true);
    expect(result.items).toEqual([
      {
        source: "obsidian",
        trust: "user_note",
        trustLabel: "user-authored note",
        ref: "A.md",
        title: "A",
        headingPath: "A > B",
        timestamp: "2026-01-01T00:00:00.000Z",
        text: "body",
      },
    ]);
  });

  it("is searched even when nothing is found", () => {
    const result = retrieveForRun(settings(true, []), [row(userMessage("q"))]);

    expect(result).toMatchObject({ searched: true, items: [] });
  });
});

describe("toRunSources", () => {
  it("keeps ids and hashes of the injected prefix only, never text", () => {
    const memory: RetrievalItem = {
      ...ITEM,
      sourceType: "memory",
      sourceRef: "mem_1",
      trust: "stored memory",
      chunkId: null,
      contentHash: null,
    };
    const retrieval = retrieveForRun(settings(true, [ITEM, memory]), [row(userMessage("q"))]);

    const sources = toRunSources(retrieval, 1);

    expect(sources).toEqual([
      { sourceType: "note", sourceRef: "A.md", chunkId: "chk_1", contentHash: "f".repeat(64) },
    ]);
    expect(JSON.stringify(sources)).not.toContain("body");
    expect(toRunSources(retrieval, 0)).toEqual([]);
  });
});
