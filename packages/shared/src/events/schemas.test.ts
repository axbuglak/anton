import type { AntonEvent, AntonEventInput, RunErrorCode } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { MAX_ASSISTANT_TEXT_LENGTH, MAX_DELTA_TEXT_LENGTH, MAX_TOOL_ID_LENGTH } from "./limits.js";
import { eventOfType, VALID_EVENTS, withoutAssigned } from "./fixtures.js";
import { RUN_ERROR_CODES, SAFE_RUN_ERROR_MESSAGES, safeRunError } from "./run-error.js";
import { antonEventInputSchema, antonEventSchema } from "./schemas.js";
import { isTerminalEvent, TERMINAL_EVENT_TYPES } from "./terminal.js";
import { TOOL_FAILURE_CODES, TOOL_REJECTION_REASONS } from "./tool-outcome.js";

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

  describe("tool events", () => {
    const TOOL_TYPES = ["tool.requested", "tool.started", "tool.completed"] as const;
    const withPayload = (
      type: (typeof TOOL_TYPES)[number],
      change: (payload: Record<string, unknown>) => void,
    ): unknown =>
      mutate(eventOfType(type), (draft) => {
        change(payloadOf(draft));
      });
    const withOutcome = (outcome: unknown): unknown =>
      withPayload("tool.completed", (payload) => {
        payload["outcome"] = outcome;
      });

    // The payload can carry facts only. A new key here must be a conscious decision, because
    // arguments, results and provider call ids must never reach a client (CLAUDE.md audit rule).
    it("carries exactly the agreed facts and nothing that could hold arguments or results", () => {
      const keysOf = (type: (typeof TOOL_TYPES)[number]): string[] =>
        Object.keys((eventOfType(type) as { payload: Record<string, unknown> }).payload).sort();

      expect(keysOf("tool.requested")).toEqual(["callOrdinal", "messageId", "toolId"]);
      expect(keysOf("tool.started")).toEqual(["callOrdinal", "toolId"]);
      expect(keysOf("tool.completed")).toEqual([
        "callOrdinal",
        "durationMs",
        "executionId",
        "outcome",
        "toolId",
      ]);
    });

    it("declares the same payload keys in the schema as the fixtures use", () => {
      const declared = (type: string): string[] => {
        const option = antonEventSchema.options.find(
          (candidate) => candidate.shape.type.value === type,
        );
        return Object.keys((option?.shape.payload as unknown as { shape: object }).shape).sort();
      };

      for (const type of TOOL_TYPES) {
        const fixture = eventOfType(type) as { payload: Record<string, unknown> };
        expect(declared(type)).toEqual(Object.keys(fixture.payload).sort());
      }
    });

    it.each(["arguments", "args", "input", "result", "output", "text", "callId", "error"])(
      "rejects a payload key %s on every tool event",
      (key) => {
        for (const type of TOOL_TYPES) {
          expect(accepts(withPayload(type, (payload) => (payload[key] = "secret")))).toBe(false);
        }
      },
    );

    it.each(TOOL_TYPES)("rejects a missing field on %s", (type) => {
      const fields = Object.keys((eventOfType(type) as { payload: object }).payload);

      for (const field of fields) {
        expect(
          accepts(
            withPayload(type, (payload) => {
              Reflect.deleteProperty(payload, field);
            }),
          ),
        ).toBe(false);
      }
    });

    describe("callOrdinal", () => {
      it.each(TOOL_TYPES)("on %s accepts 1 and the largest safe integer", (type) => {
        expect(accepts(withPayload(type, (payload) => (payload["callOrdinal"] = 1)))).toBe(true);
        const largest = withPayload(
          type,
          (payload) => (payload["callOrdinal"] = Number.MAX_SAFE_INTEGER),
        );

        expect(accepts(largest)).toBe(true);
      });

      it.each([
        0,
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
        1e21,
        "1",
        null,
        undefined,
      ])("on every tool event rejects %j", (ordinal) => {
        for (const type of TOOL_TYPES) {
          const event = withPayload(type, (payload) => (payload["callOrdinal"] = ordinal));

          expect(accepts(event)).toBe(false);
        }
      });
    });

    describe("toolId", () => {
      const withToolId = (toolId: unknown): unknown[] =>
        TOOL_TYPES.map((type) => withPayload(type, (payload) => (payload["toolId"] = toolId)));

      it.each(["echo", "obsidian.search", "web.search_news", "a", "a1.b2_c3", "notes.v2"])(
        "accepts %j",
        (toolId) => {
          expect(withToolId(toolId).every(accepts)).toBe(true);
        },
      );

      it("accepts null on every tool event: the model named a tool that does not exist", () => {
        expect(withToolId(null).every(accepts)).toBe(true);
      });

      it.each([
        "",
        "Echo",
        "1echo",
        "_echo",
        "echo_",
        "echo__x",
        "echo-x",
        "echo x",
        "echo\n",
        "\necho",
        ".echo",
        "echo.",
        "a..b",
        "a._b",
        "a.1b",
        "ech\u00f6",
        "\uff45cho",
        "обер",
        "echo\u0000",
        42,
        undefined,
      ])("rejects %j", (toolId) => {
        expect(withToolId(toolId).some(accepts)).toBe(false);
      });

      it("accepts the longest ID and rejects one more character", () => {
        expect(withToolId("a".repeat(MAX_TOOL_ID_LENGTH)).every(accepts)).toBe(true);
        expect(withToolId("a".repeat(MAX_TOOL_ID_LENGTH + 1)).some(accepts)).toBe(false);
      });
    });

    describe("tool.requested messageId", () => {
      it.each(["", "run_01ABC", "msg_", "msg_1\n", null, undefined])("rejects %j", (messageId) => {
        const event = withPayload(
          "tool.requested",
          (payload) => (payload["messageId"] = messageId),
        );

        expect(accepts(event)).toBe(false);
      });
    });

    describe("tool.completed", () => {
      it.each(["", "exec_", "msg_01ABC", "exec_1\n", "exec_" + "a".repeat(65), null, 5])(
        "rejects executionId %j",
        (executionId) => {
          const event = withPayload(
            "tool.completed",
            (payload) => (payload["executionId"] = executionId),
          );

          expect(accepts(event)).toBe(false);
        },
      );

      it("accepts the longest execution id", () => {
        const event = withPayload(
          "tool.completed",
          (payload) => (payload["executionId"] = "exec_" + "a".repeat(64)),
        );

        expect(accepts(event)).toBe(true);
      });

      it.each([0, 1, 120_000, Number.MAX_SAFE_INTEGER])("accepts durationMs %j", (durationMs) => {
        const event = withPayload(
          "tool.completed",
          (payload) => (payload["durationMs"] = durationMs),
        );

        expect(accepts(event)).toBe(true);
      });

      it.each([
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
        "5",
        null,
      ])("rejects durationMs %j", (durationMs) => {
        const event = withPayload(
          "tool.completed",
          (payload) => (payload["durationMs"] = durationMs),
        );

        expect(accepts(event)).toBe(false);
      });
    });

    describe("outcome", () => {
      it.each([
        { status: "succeeded", resultChars: 0, truncated: false },
        { status: "succeeded", resultChars: 1_000_000, truncated: true },
        ...TOOL_REJECTION_REASONS.map((reason) => ({ status: "rejected", reason })),
        ...TOOL_FAILURE_CODES.map((code) => ({ status: "failed", code })),
        { status: "timed_out" },
        { status: "cancelled" },
      ])("accepts %j", (outcome) => {
        expect(accepts(withOutcome(outcome))).toBe(true);
      });

      it.each([
        ["an unknown status", { status: "running" }],
        ["the recovery-only status", { status: "interrupted" }],
        ["a missing status", { resultChars: 1, truncated: false }],
        ["a null outcome", null],
        ["a string outcome", "succeeded"],
        ["succeeded without resultChars", { status: "succeeded", truncated: false }],
        ["succeeded without truncated", { status: "succeeded", resultChars: 1 }],
        [
          "succeeded with negative resultChars",
          { status: "succeeded", resultChars: -1, truncated: false },
        ],
        [
          "succeeded with fractional resultChars",
          { status: "succeeded", resultChars: 1.5, truncated: false },
        ],
        [
          "succeeded with NaN resultChars",
          { status: "succeeded", resultChars: Number.NaN, truncated: false },
        ],
        [
          "succeeded with a string truncated",
          { status: "succeeded", resultChars: 1, truncated: "no" },
        ],
        [
          "succeeded carrying a failure code",
          { status: "succeeded", resultChars: 1, truncated: false, code: "tool_threw" },
        ],
        [
          "succeeded carrying the result text",
          { status: "succeeded", resultChars: 1, truncated: false, text: "x" },
        ],
        ["rejected without a reason", { status: "rejected" }],
        ["rejected with an unknown reason", { status: "rejected", reason: "denied" }],
        [
          "rejected with a failure code as its reason",
          { status: "rejected", reason: "tool_threw" },
        ],
        ["rejected with resultChars", { status: "rejected", reason: "disabled", resultChars: 1 }],
        ["failed without a code", { status: "failed" }],
        ["failed with an unknown code", { status: "failed", code: "boom" }],
        ["failed with a rejection reason as its code", { status: "failed", code: "disabled" }],
        ["failed with the error text", { status: "failed", code: "tool_threw", message: "stack" }],
        ["timed_out with a code", { status: "timed_out", code: "tool_threw" }],
        ["timed_out with a reason", { status: "timed_out", reason: "disabled" }],
        ["cancelled with extra data", { status: "cancelled", resultChars: 0 }],
      ])("rejects %s", (_name, outcome) => {
        expect(accepts(withOutcome(outcome))).toBe(false);
      });

      it("lists the same rejection reasons and failure codes as the domain", () => {
        expect([...TOOL_REJECTION_REASONS]).toEqual([
          "unknown_tool",
          "invalid_arguments",
          "disabled",
          "permission_denied",
          "policy_denied",
          "duplicate_call",
        ]);
        expect([...TOOL_FAILURE_CODES]).toEqual([
          "tool_threw",
          "output_schema_mismatch",
          "output_not_json",
          "output_too_large",
        ]);
      });
    });

    it("rejects the type of one tool event with the payload of another", () => {
      const started = eventOfType("tool.started") as { payload: unknown };
      const asRequested = mutate(eventOfType("tool.requested"), (draft) => {
        draft["payload"] = started.payload;
      });
      const requested = eventOfType("tool.requested") as { payload: unknown };
      const asStarted = mutate(eventOfType("tool.started"), (draft) => {
        draft["payload"] = requested.payload;
      });

      expect(accepts(asRequested)).toBe(false);
      expect(accepts(asStarted)).toBe(false);
    });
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
    ["tool.requested", false],
    ["tool.started", false],
    ["tool.completed", false],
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
