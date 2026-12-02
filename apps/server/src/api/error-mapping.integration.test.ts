import { RepositoryError } from "@anton/domain";
import type { RepositoryErrorCode } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { SendMessageError } from "../application/chat-errors.js";
import type { SendMessageErrorCode } from "../application/chat-errors.js";
import type { ApiErrorCode } from "@anton/shared";
import { expectApiError, useApiHarness } from "./api-test-harness.js";

const TEST_TIMEOUT_MS = 15_000;
const SECRET = "SECRET-marker-must-not-leak";
const SEND_PATH = "/test/throw-send/:code";
const REPOSITORY_PATH = "/test/throw-repository/:code";
const UNKNOWN_PATH = "/test/throw-unknown";

// Expectations are written out, not read from the mapping tables, so a wrong table fails here.
const SEND_EXPECTATIONS: readonly [SendMessageErrorCode, number, string][] = [
  ["invalid_text", 400, "The message text is not valid."],
  ["conversation_not_found", 404, "Conversation not found."],
  ["conversation_archived", 409, "The conversation is archived."],
  ["conversation_busy", 409, "The conversation already has a run in progress."],
  ["capacity_exceeded", 503, "Too many runs are in progress."],
  ["shutting_down", 503, "The server is shutting down."],
];

const REPOSITORY_EXPECTATIONS: readonly [RepositoryErrorCode, number, ApiErrorCode][] = [
  ["conversation_not_found", 404, "conversation_not_found"],
  ["message_not_found", 404, "message_not_found"],
  ["invalid_cursor", 400, "invalid_cursor"],
  ["invalid_page_limit", 400, "invalid_page_limit"],
  ["invalid_title", 400, "invalid_title"],
  ["message_too_large", 500, "internal_error"],
  ["invalid_message", 500, "internal_error"],
  ["invalid_status", 500, "internal_error"],
  ["invalid_status_transition", 500, "internal_error"],
  ["role_changed", 500, "internal_error"],
  ["corrupt_row", 500, "internal_error"],
];

const startHarness = useApiHarness({
  registerExtraRoutes: (app) => {
    app.get<{ Params: { code: string } }>(SEND_PATH, (request) => {
      throw new SendMessageError(request.params.code as SendMessageErrorCode);
    });
    app.get<{ Params: { code: string } }>(REPOSITORY_PATH, (request) => {
      throw new RepositoryError(request.params.code as RepositoryErrorCode, "conv_01ABC");
    });
    app.get(UNKNOWN_PATH, () => {
      throw new Error(`database exploded near ${SECRET}`);
    });
  },
});

describe("error mapping through the real handler", { timeout: TEST_TIMEOUT_MS }, () => {
  it.each(SEND_EXPECTATIONS)("maps SendMessageError %s to %i", async (code, status, message) => {
    const harness = await startHarness();
    const response = await harness.json("GET", `/test/throw-send/${code}`);

    expectApiError(response, status, code);
    expect((response.body as { error: { message: string } }).error.message).toBe(message);
  });

  it.each(REPOSITORY_EXPECTATIONS)(
    "maps RepositoryError %s to %i %s without the thrown id",
    async (code, status, apiCode) => {
      const harness = await startHarness();
      const response = await harness.json("GET", `/test/throw-repository/${code}`);

      expectApiError(response, status, apiCode);
      expect(response.text).not.toContain("conv_01ABC");
    },
  );

  it("answers an unknown error with a fixed 500 and keeps its text out of the response", async () => {
    const harness = await startHarness();
    const response = await harness.json("GET", UNKNOWN_PATH);

    expectApiError(response, 500, "internal_error");
    expect(response.text).not.toContain(SECRET);
  });
});
