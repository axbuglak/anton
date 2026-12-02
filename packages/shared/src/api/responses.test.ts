import { describe, expect, it } from "vitest";
import {
  API_ERROR_CODES,
  apiErrorBodySchema,
  cancelRunResponseSchema,
  conversationDtoSchema,
  healthResponseSchema,
  messageDtoSchema,
  pageSchema,
  sendMessageResponseSchema,
} from "./responses.js";

const MAX_ERROR_FIELDS = 10;

const conversation = {
  id: "conv_01HZX3Y0A1B2C3D4E5F6G7H8J9",
  title: "Plan",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  archivedAt: null,
  activeRunId: null,
};

const message = {
  id: "msg_01HZX3Y0A1B2C3D4E5F6G7H8J9",
  conversationId: conversation.id,
  sequence: 1,
  role: "user",
  status: "complete",
  text: "hi",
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
