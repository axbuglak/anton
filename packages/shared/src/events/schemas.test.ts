import type { AntonEvent, AntonEventInput, RunErrorCode } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { MAX_ASSISTANT_TEXT_LENGTH, MAX_DELTA_TEXT_LENGTH } from "./limits.js";
import { eventOfType, VALID_EVENTS, withoutAssigned } from "./fixtures.js";
import { RUN_ERROR_CODES, SAFE_RUN_ERROR_MESSAGES, safeRunError } from "./run-error.js";
import { antonEventInputSchema, antonEventSchema } from "./schemas.js";
import { isTerminalEvent, TERMINAL_EVENT_TYPES } from "./terminal.js";

// Plain-data clone that lets a test change one field without a type error on the union.
function mutate(event: AntonEvent, change: (draft: Record<string, unknown>) => void): unknown {
  const draft = JSON.parse(JSON.stringify(event)) as Record<string, unknown>;
  change(draft);
  return draft;
}

function payloadOf(draft: Record<string, unknown>): Record<string, unknown> {
  return draft["payload"] as Record<string, unknown>;
}

function accepts(raw: unknown): boolean {
  return antonEventSchema.safeParse(raw).success;
}

describe("antonEventSchema", () => {
  it.each(VALID_EVENTS.map((event) => [event.type, event] as const))(
    "accepts a valid %s",
    (_type, event) => {
      expect(antonEventSchema.parse(event)).toEqual(event);
    },
  );

  it("accepts run.completed without costUsd", () => {
    const event = mutate(eventOfType("run.completed"), (draft) => {
      delete (payloadOf(draft)["usage"] as Record<string, unknown>)["costUsd"];
    });

    expect(accepts(event)).toBe(true);
  });

  it("rejects an extra key at the envelope", () => {
    expect(accepts(mutate(eventOfType("run.started"), (draft) => (draft["extra"] = 1)))).toBe(
      false,
    );
  });

  it.each(VALID_EVENTS.map((event) => event.type))("rejects an extra payload key on %s", (type) => {
    const event = mutate(eventOfType(type), (draft) => (payloadOf(draft)["extra"] = 1));

    expect(accepts(event)).toBe(false);
  });

  it("rejects an extra key inside usage and error", () => {
    const usage = mutate(eventOfType("run.completed"), (draft) => {
      (payloadOf(draft)["usage"] as Record<string, unknown>)["extra"] = 1;
    });
    const error = mutate(eventOfType("run.failed"), (draft) => {
      (payloadOf(draft)["error"] as Record<string, unknown>)["extra"] = 1;
    });

    expect(accepts(usage)).toBe(false);
    expect(accepts(error)).toBe(false);
  });

  it("rejects a missing payload field", () => {
    const event = mutate(eventOfType("assistant.delta"), (draft) => {
      delete payloadOf(draft)["text"];
    });

    expect(accepts(event)).toBe(false);
  });

  describe("delta and message text", () => {
    const delta = (text: string): unknown =>
      mutate(eventOfType("assistant.delta"), (draft) => (payloadOf(draft)["text"] = text));
    const message = (text: string): unknown =>
      mutate(eventOfType("assistant.message"), (draft) => (payloadOf(draft)["text"] = text));

    it("rejects an empty delta and one over the cap", () => {
      expect(accepts(delta(""))).toBe(false);
      expect(accepts(delta("a".repeat(MAX_DELTA_TEXT_LENGTH)))).toBe(true);
      expect(accepts(delta("a".repeat(MAX_DELTA_TEXT_LENGTH + 1)))).toBe(false);
    });

    it("accepts an empty assistant message and rejects one over the cap", () => {
      expect(accepts(message(""))).toBe(true);
      expect(accepts(message("a".repeat(MAX_ASSISTANT_TEXT_LENGTH)))).toBe(true);
      expect(accepts(message("a".repeat(MAX_ASSISTANT_TEXT_LENGTH + 1)))).toBe(false);
    });
  });

  describe("ids", () => {
    const withRunId = (runId: unknown): unknown =>
      mutate(eventOfType("run.started"), (draft) => (draft["runId"] = runId));

    it.each([
      "",
      "run_",
      "conv_01ABC",
      "run_01ABC\n",
      "\nrun_01ABC",
      "run_01 ABC",
      "run_01ABC\nrun_02",
      "run_０１",
      "run_аbc",
      "run_" + "a".repeat(65),
      42,
      null,
    ])("rejects run id %j", (runId) => {
      expect(accepts(withRunId(runId))).toBe(false);
    });

    it("accepts the longest run id", () => {
      expect(accepts(withRunId("run_" + "a".repeat(64)))).toBe(true);
    });

    it("rejects malformed conversation and message ids", () => {
      const conversation = mutate(eventOfType("run.started"), (d) => (d["conversationId"] = "c_1"));
      const user = mutate(
        eventOfType("run.started"),
        (draft) => (payloadOf(draft)["userMessageId"] = "msg_1\n"),
      );
      const nullable = mutate(
        eventOfType("run.cancelled"),
        (draft) => (payloadOf(draft)["messageId"] = "bad"),
      );

      expect(accepts(conversation)).toBe(false);
      expect(accepts(user)).toBe(false);
      expect(accepts(nullable)).toBe(false);
    });
  });

  describe("seq and timestamp", () => {
    it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "1"])(
      "rejects seq %j",
      (seq) => {
        expect(accepts(mutate(eventOfType("run.started"), (draft) => (draft["seq"] = seq)))).toBe(
          false,
        );
      },
    );

    it("accepts the largest safe seq", () => {
      const event = mutate(
        eventOfType("run.started"),
        (draft) => (draft["seq"] = Number.MAX_SAFE_INTEGER),
      );

      expect(accepts(event)).toBe(true);
    });

    it.each([
      "2026-01-02T03:04:05Z",
      "2026-01-02T03:04:05.678+01:00",
      "2026-02-30T03:04:05.678Z",
      "2026-01-02",
      "not a date",
      "",
    ])("rejects timestamp %j", (timestamp) => {
      const event = mutate(eventOfType("run.started"), (draft) => (draft["timestamp"] = timestamp));

      expect(accepts(event)).toBe(false);
    });
  });

  it("rejects version 2 and a missing version", () => {
    expect(accepts(mutate(eventOfType("run.started"), (d) => (d["version"] = 2)))).toBe(false);
    const withoutVersion = mutate(eventOfType("run.started"), (draft) => {
      delete draft["version"];
    });

    expect(accepts(withoutVersion)).toBe(false);
  });

  it("rejects an unknown type", () => {
    expect(accepts(mutate(eventOfType("run.started"), (d) => (d["type"] = "tool.call")))).toBe(
      false,
    );
  });

  describe("run.completed usage", () => {
    const withUsage = (usage: Record<string, unknown>): unknown =>
      mutate(eventOfType("run.completed"), (draft) => (payloadOf(draft)["usage"] = usage));

    it.each([
      { inputTokens: -1, outputTokens: 0 },
      { inputTokens: 0, outputTokens: -1 },
      { inputTokens: 1.5, outputTokens: 0 },
      { inputTokens: 0, outputTokens: Number.NaN },
      { inputTokens: 0, outputTokens: 0, costUsd: -0.01 },
      { inputTokens: 0, outputTokens: 0, costUsd: Number.POSITIVE_INFINITY },
      { inputTokens: 0, outputTokens: 0, costUsd: Number.NaN },
      { inputTokens: 0 },
    ])("rejects usage %j", (usage) => {
      expect(accepts(withUsage(usage))).toBe(false);
    });

    it("accepts zero tokens and zero cost", () => {
      expect(accepts(withUsage({ inputTokens: 0, outputTokens: 0, costUsd: 0 }))).toBe(true);
    });

    it("rejects an unknown finish reason", () => {
      const event = mutate(
        eventOfType("run.completed"),
        (draft) => (payloadOf(draft)["finishReason"] = "tool_calls"),
      );

      expect(accepts(event)).toBe(false);
    });
  });

  describe("run.failed error", () => {
    const withError = (error: Record<string, unknown>): unknown =>
      mutate(eventOfType("run.failed"), (draft) => (payloadOf(draft)["error"] = error));
    const error = (overrides: Record<string, unknown>): Record<string, unknown> => ({
      code: "internal",
      message: "Failed.",
      retryable: false,
      ...overrides,
    });

    it.each(["a\nb", "a\rb", "a\u0000b", "a\u001Fb", "a\u007Fb", "a b", "a b", "a\tb"])(
      "rejects control characters in message %j",
      (message) => {
        expect(accepts(withError(error({ message })))).toBe(false);
      },
    );

    it.each([
      ["C1 control U+0080", "a\u0080b"],
      ["C1 control U+009F", "a\u009Fb"],
      ["zero width space U+200B", "a​b"],
      ["right-to-left mark U+200F", "a‏b"],
      ["bidi embedding U+202A", "a‪b"],
      ["bidi override U+202E", "a‮b"],
      ["word joiner U+2060", "a⁠b"],
      ["invisible operator U+2064", "a⁤b"],
      ["bidi isolate U+2066", "a⁦b"],
      ["bidi isolate U+2069", "a⁩b"],
      ["byte order mark U+FEFF", "a﻿b"],
    ])("rejects %s in a message", (_name, message) => {
      expect(accepts(withError(error({ message })))).toBe(false);
    });

    it("still accepts ordinary non-ASCII text in a message", () => {
      expect(accepts(withError(error({ message: "Ошибка 失败 café" })))).toBe(true);
    });

    it("rejects an empty or over-long message", () => {
      expect(accepts(withError(error({ message: "" })))).toBe(false);
      expect(accepts(withError(error({ message: "a".repeat(200) })))).toBe(true);
      expect(accepts(withError(error({ message: "a".repeat(201) })))).toBe(false);
    });

    it("rejects an unknown code and a non-boolean retryable", () => {
      expect(accepts(withError(error({ code: "quota" })))).toBe(false);
      expect(accepts(withError(error({ retryable: "yes" })))).toBe(false);
    });

    it.each(RUN_ERROR_CODES)("accepts the safe error for code %s", (code) => {
      expect(accepts(withError({ ...safeRunError(code, true) }))).toBe(true);
    });
  });
});

describe("antonEventInputSchema", () => {
  it.each(VALID_EVENTS.map((event) => [event.type, event] as const))(
    "accepts %s without seq and timestamp",
    (_type, event) => {
      expect(antonEventInputSchema.parse(withoutAssigned(event))).toEqual(withoutAssigned(event));
    },
  );

  it.each(VALID_EVENTS.map((event) => [event.type, event] as const))(
    "rejects %s when seq or timestamp is present",
    (_type, event) => {
      expect(antonEventInputSchema.safeParse(event).success).toBe(false);
    },
  );
});

describe("isTerminalEvent", () => {
  it.each([
    ["run.started", false],
    ["assistant.delta", false],
    ["assistant.message", false],
    ["run.completed", true],
    ["run.failed", true],
    ["run.cancelled", true],
  ] as const)("%s -> %s", (type, expected) => {
    expect(isTerminalEvent(eventOfType(type))).toBe(expected);
  });

  it("lists exactly the terminal types", () => {
    const terminalFromGuard = VALID_EVENTS.filter(isTerminalEvent).map((event) => event.type);

    expect([...TERMINAL_EVENT_TYPES].sort()).toEqual([...terminalFromGuard].sort());
  });
});

describe("run errors", () => {
  it("has a distinct safe message for every code", () => {
    const messages = RUN_ERROR_CODES.map((code) => SAFE_RUN_ERROR_MESSAGES[code]);

    expect(new Set(messages).size).toBe(RUN_ERROR_CODES.length);
  });

  it("never names a provider, a key or a gateway", () => {
    const all = Object.values(SAFE_RUN_ERROR_MESSAGES).join(" ").toLowerCase();

    for (const word of ["ibm", "claude", "anthropic", "key", "token", "bearer", "http"]) {
      expect(all).not.toContain(word);
    }
  });

  it("builds the error payload", () => {
    expect(safeRunError("rate-limit", true)).toEqual({
      code: "rate-limit",
      message: SAFE_RUN_ERROR_MESSAGES["rate-limit"],
      retryable: true,
    });
  });
});

describe("compile-time contract", () => {
  it("rejects values the domain types do not allow", () => {
    const started = withoutAssigned(eventOfType("run.started"));
    // @ts-expect-error a seq is assigned by the bus, so a producer input must not carry one
    const withSeq: AntonEventInput = { ...started, seq: 1 };
    // @ts-expect-error an unknown run error code is not assignable
    const badCode: RunErrorCode = "quota";

    expect([withSeq.type, badCode]).toEqual(["run.started", "quota"]);
  });
});
