import { describe, expect, it } from "vitest";
import {
  API_ERROR_CODES,
  apiErrorBodySchema,
  cancelRunResponseSchema,
  conversationDtoSchema,
  healthResponseSchema,
  messageDtoSchema,
  pageSchema,
  runDtoSchema,
  runStatusSchema,
  sendMessageResponseSchema,
} from "./responses.js";
import type { RunDto } from "./responses.js";
import { RUN_ERROR_CODES, safeRunError } from "../events/run-error.js";
import { RUN_STATUSES } from "../events/run-status.js";

const MAX_ERROR_FIELDS = 10;

const conversation = {
  id: "conv_01HZX3Y0A1B2C3D4E5F6G7H8J9",
  title: "Plan",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  archivedAt: null,
  activeRunId: null,
  retrievalEnabled: null,
};

const message = {
  id: "msg_01HZX3Y0A1B2C3D4E5F6G7H8J9",
  conversationId: conversation.id,
  sequence: 1,
  role: "user",
  status: "complete",
  text: "hi",
  toolCalls: [],
  toolResult: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("conversationDtoSchema", () => {
  it("accepts null and set archivedAt and activeRunId", () => {
    expect(conversationDtoSchema.safeParse(conversation).success).toBe(true);
    expect(
      conversationDtoSchema.safeParse({
        ...conversation,
        archivedAt: "2026-01-02T00:00:00.000Z",
        activeRunId: "run_01HZX3Y0A1B2C3D4E5F6G7H8J9",
      }).success,
    ).toBe(true);
  });

  it("rejects an extra key and a missing key", () => {
    expect(conversationDtoSchema.safeParse({ ...conversation, secret: "x" }).success).toBe(false);
    const incomplete: Partial<typeof conversation> = { ...conversation };
    delete incomplete.activeRunId;
    expect(conversationDtoSchema.safeParse(incomplete).success).toBe(false);
  });
});

describe("messageDtoSchema", () => {
  it("accepts every role and status", () => {
    for (const role of ["user", "assistant", "system", "tool"]) {
      expect(messageDtoSchema.safeParse({ ...message, role }).success).toBe(true);
    }
    for (const status of ["streaming", "complete", "failed", "cancelled"]) {
      expect(messageDtoSchema.safeParse({ ...message, status }).success).toBe(true);
    }
  });

  it("rejects unknown roles, statuses and extra keys", () => {
    expect(messageDtoSchema.safeParse({ ...message, role: "admin" }).success).toBe(false);
    expect(messageDtoSchema.safeParse({ ...message, status: "done" }).success).toBe(false);
    expect(messageDtoSchema.safeParse({ ...message, providerMetadata: {} }).success).toBe(false);
  });

  it("bounds the tool previews and keeps unknown keys out", () => {
    const call = { id: "call_1", toolName: "system.get_time", argumentsPreview: "{}" };
    const result = { toolCallId: "call_1", status: "succeeded", durationMs: 3, preview: "x" };
    expect(messageDtoSchema.safeParse({ ...message, toolCalls: [call] }).success).toBe(true);
    expect(messageDtoSchema.safeParse({ ...message, toolResult: result }).success).toBe(true);
    const tooLong = "x".repeat(2001);
    expect(
      messageDtoSchema.safeParse({
        ...message,
        toolCalls: [{ ...call, argumentsPreview: tooLong }],
      }).success,
    ).toBe(false);
    expect(
      messageDtoSchema.safeParse({ ...message, toolResult: { ...result, preview: tooLong } })
        .success,
    ).toBe(false);
    expect(
      messageDtoSchema.safeParse({ ...message, toolCalls: [{ ...call, raw: "x" }] }).success,
    ).toBe(false);
  });

  it("requires a positive integer sequence", () => {
    expect(messageDtoSchema.safeParse({ ...message, sequence: 0 }).success).toBe(false);
    expect(messageDtoSchema.safeParse({ ...message, sequence: 1.5 }).success).toBe(false);
  });
});

describe("pageSchema", () => {
  const schema = pageSchema(messageDtoSchema);

  it("accepts a string or null nextCursor", () => {
    expect(schema.safeParse({ items: [message], nextCursor: "abc" }).success).toBe(true);
    expect(schema.safeParse({ items: [], nextCursor: null }).success).toBe(true);
  });

  it("rejects a missing or non-string cursor, bad items and extra keys", () => {
    expect(schema.safeParse({ items: [] }).success).toBe(false);
    expect(schema.safeParse({ items: [], nextCursor: 1 }).success).toBe(false);
    expect(schema.safeParse({ items: [{ ...message, extra: 1 }], nextCursor: null }).success).toBe(
      false,
    );
    expect(schema.safeParse({ items: [], nextCursor: null, total: 0 }).success).toBe(false);
  });
});

describe("sendMessageResponseSchema", () => {
  it("accepts a run id and rejects extras", () => {
    expect(sendMessageResponseSchema.safeParse({ runId: "run_1" }).success).toBe(true);
    expect(sendMessageResponseSchema.safeParse({ runId: "run_1", extra: 1 }).success).toBe(false);
    expect(sendMessageResponseSchema.safeParse({}).success).toBe(false);
  });
});

describe("cancelRunResponseSchema", () => {
  it("accepts both outcomes only", () => {
    expect(cancelRunResponseSchema.safeParse({ outcome: "cancel_requested" }).success).toBe(true);
    expect(cancelRunResponseSchema.safeParse({ outcome: "not_active" }).success).toBe(true);
    expect(cancelRunResponseSchema.safeParse({ outcome: "done" }).success).toBe(false);
  });

  it("rejects extra keys", () => {
    expect(
      cancelRunResponseSchema.safeParse({ outcome: "not_active", runId: "run_1" }).success,
    ).toBe(false);
  });
});

describe("API_ERROR_CODES", () => {
  // Cannot import the server here, so the codes of its error handler and
  // `sendErrorResponse` are listed literally.
  const SERVER_CODES = [
    "bad_request",
    "unauthorized",
    "forbidden",
    "not_found",
    "method_not_allowed",
    "payload_too_large",
    "unsupported_media_type",
    "too_many_requests",
    "request_error",
    "internal_error",
    "run_not_found",
    "replay_gap",
    "sse_capacity",
  ];

  it.each(SERVER_CODES)("includes %s", (code) => {
    expect(API_ERROR_CODES).toContain(code);
  });

  it("has no duplicates", () => {
    expect(new Set(API_ERROR_CODES).size).toBe(API_ERROR_CODES.length);
  });
});

describe("apiErrorBodySchema", () => {
  const error = { code: "not_found", message: "Route not found", requestId: "req_1" };

  it("accepts the body of the error handler", () => {
    expect(apiErrorBodySchema.safeParse({ error }).success).toBe(true);
    expect(
      apiErrorBodySchema.safeParse({
        error: { code: "internal_error", message: "Internal server error", requestId: "req_2" },
      }).success,
    ).toBe(true);
  });

  it("accepts field details up to the maximum count", () => {
    const fields = Array.from({ length: MAX_ERROR_FIELDS }, () => ({
      path: "text",
      code: "too_big",
    }));
    expect(apiErrorBodySchema.safeParse({ error: { ...error, fields } }).success).toBe(true);
    expect(
      apiErrorBodySchema.safeParse({
        error: { ...error, fields: [...fields, { path: "x", code: "y" }] },
      }).success,
    ).toBe(false);
  });

  it("rejects malformed field details", () => {
    expect(
      apiErrorBodySchema.safeParse({ error: { ...error, fields: [{ path: 1, code: "x" }] } })
        .success,
    ).toBe(false);
    expect(
      apiErrorBodySchema.safeParse({
        error: { ...error, fields: [{ path: "a", code: "x", m: 1 }] },
      }).success,
    ).toBe(false);
  });

  it("rejects extra keys at both levels and unknown codes", () => {
    expect(apiErrorBodySchema.safeParse({ error, stack: "x" }).success).toBe(false);
    expect(apiErrorBodySchema.safeParse({ error: { ...error, stack: "x" } }).success).toBe(false);
    expect(apiErrorBodySchema.safeParse({ error: { ...error, code: "made_up" } }).success).toBe(
      false,
    );
  });
});

describe("healthResponseSchema", () => {
  const health = { status: "ok", version: "0.0.0", uptimeSeconds: 12 };

  it("accepts the health body of the server", () => {
    expect(healthResponseSchema.safeParse(health).success).toBe(true);
  });

  it("rejects another status, a negative uptime and an extra key", () => {
    expect(healthResponseSchema.safeParse({ ...health, status: "degraded" }).success).toBe(false);
    expect(healthResponseSchema.safeParse({ ...health, uptimeSeconds: -1 }).success).toBe(false);
    expect(healthResponseSchema.safeParse({ ...health, host: "x" }).success).toBe(false);
  });

  it("rejects a missing key", () => {
    expect(healthResponseSchema.safeParse({ status: "ok", version: "0.0.0" }).success).toBe(false);
  });
});

describe("runDtoSchema", () => {
  const run = {
    id: "run_01HZX3Y0A1B2C3D4E5F6G7H8J9",
    conversationId: conversation.id,
    status: "model_running",
    startedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:01.000Z",
    completedAt: null,
    error: null,
    finishReason: null,
    usage: null,
    userMessageId: message.id,
    assistantMessageId: null,
    sources: [],
  };

  const COMPLETED_AT = "2026-01-01T00:00:02.000Z";
  const TERMINAL_STATUSES = ["completed", "failed", "cancelled", "interrupted"] as const;

  function coherentRun(status: (typeof RUN_STATUSES)[number]): RunDto {
    const isTerminal = (TERMINAL_STATUSES as readonly string[]).includes(status);
    return {
      ...run,
      status,
      completedAt: isTerminal ? COMPLETED_AT : null,
      error: status === "failed" ? safeRunError("internal", false) : null,
    };
  }

  it("accepts a transient run", () => {
    expect(runDtoSchema.safeParse(run).success).toBe(true);
  });

  it("accepts every status in its coherent shape", () => {
    for (const status of RUN_STATUSES) {
      const coherent = coherentRun(status);
      expect(runDtoSchema.safeParse(coherent).success).toBe(true);
      expect(runStatusSchema.safeParse(status).success).toBe(true);
    }
    expect(runStatusSchema.safeParse("paused").success).toBe(false);
    expect(runDtoSchema.safeParse({ ...run, status: "paused" }).success).toBe(false);
  });

  it("rejects a terminal status without a completion time and a transient one with it", () => {
    for (const status of TERMINAL_STATUSES) {
      expect(runDtoSchema.safeParse({ ...coherentRun(status), completedAt: null }).success).toBe(
        false,
      );
    }
    expect(runDtoSchema.safeParse({ ...run, completedAt: COMPLETED_AT }).success).toBe(false);
  });

  it("rejects an error on a status other than failed, and failed without an error", () => {
    const error = safeRunError("internal", false);
    for (const status of RUN_STATUSES.filter((candidate) => candidate !== "failed")) {
      expect(runDtoSchema.safeParse({ ...coherentRun(status), error }).success).toBe(false);
    }
    expect(runDtoSchema.safeParse({ ...coherentRun("failed"), error: null }).success).toBe(false);
  });

  it("rejects a finish reason on a status other than completed", () => {
    for (const status of RUN_STATUSES.filter((candidate) => candidate !== "completed")) {
      expect(runDtoSchema.safeParse({ ...coherentRun(status), finishReason: "stop" }).success).toBe(
        false,
      );
    }
  });

  it("accepts usage on every terminal status and rejects it on a transient one", () => {
    const usage = { inputTokens: 1, outputTokens: 2 };
    for (const status of TERMINAL_STATUSES) {
      expect(runDtoSchema.safeParse({ ...coherentRun(status), usage }).success).toBe(true);
    }
    expect(runDtoSchema.safeParse({ ...run, usage }).success).toBe(false);
  });

  it("rejects an error message that is not the fixed text of its code", () => {
    const error = { ...safeRunError("auth", false), message: "Provider said: key abc rejected" };
    expect(runDtoSchema.safeParse({ ...coherentRun("failed"), error }).success).toBe(false);
  });

  it("accepts a completed run with usage and finish reason, with and without cost", () => {
    const completed = {
      ...run,
      status: "completed",
      completedAt: "2026-01-01T00:00:02.000Z",
      finishReason: "stop",
    };
    expect(
      runDtoSchema.safeParse({ ...completed, usage: { inputTokens: 1, outputTokens: 2 } }).success,
    ).toBe(true);
    expect(
      runDtoSchema.safeParse({
        ...completed,
        usage: { inputTokens: 1, outputTokens: 2, costUsd: 0.1 },
      }).success,
    ).toBe(true);
  });

  it("accepts a failed run for every error code", () => {
    for (const code of RUN_ERROR_CODES) {
      const failed = { ...coherentRun("failed"), error: safeRunError(code, false) };
      expect(runDtoSchema.safeParse(failed).success).toBe(true);
    }
  });

  it("rejects an unknown error code, a negative or fractional token count and a bad finish reason", () => {
    const failed = coherentRun("failed");
    const completed = { ...coherentRun("completed"), finishReason: "stop" };
    const error = { code: "made_up", message: "x", retryable: false };
    expect(runDtoSchema.safeParse({ ...failed, error }).success).toBe(false);
    expect(
      runDtoSchema.safeParse({ ...completed, usage: { inputTokens: 1, outputTokens: 1 } }).success,
    ).toBe(true);
    for (const usage of [
      { inputTokens: -1, outputTokens: 0 },
      { inputTokens: 1.5, outputTokens: 0 },
      { inputTokens: 0, outputTokens: 0, costUsd: -1 },
    ]) {
      expect(runDtoSchema.safeParse({ ...completed, usage }).success).toBe(false);
    }
    expect(runDtoSchema.safeParse({ ...completed, finishReason: "tool_calls" }).success).toBe(
      false,
    );
  });

  it("rejects extra keys at every level, so a leaked field fails", () => {
    expect(runDtoSchema.safeParse({ ...run, providerId: "x" }).success).toBe(false);
    expect(runDtoSchema.safeParse({ ...run, modelId: "x" }).success).toBe(false);
    expect(runDtoSchema.safeParse({ ...run, transitions: [] }).success).toBe(false);
    expect(
      runDtoSchema.safeParse({
        ...coherentRun("failed"),
        error: { ...safeRunError("auth", true), cause: "x" },
      }).success,
    ).toBe(false);
    expect(
      runDtoSchema.safeParse({
        ...coherentRun("completed"),
        usage: { inputTokens: 1, outputTokens: 1, raw: 1 },
      }).success,
    ).toBe(false);
  });

  it("rejects a missing key", () => {
    const incomplete: Partial<typeof run> = { ...run };
    delete incomplete.completedAt;
    expect(runDtoSchema.safeParse(incomplete).success).toBe(false);
  });
});
