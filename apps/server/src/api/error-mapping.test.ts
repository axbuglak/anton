import { RepositoryError, type RepositoryErrorCode } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { SendMessageError, type SendMessageErrorCode } from "../application/index.js";
import {
  REPOSITORY_ERROR_MAPPING,
  resolveApiError,
  SEND_MESSAGE_ERROR_MAPPING,
} from "./error-mapping.js";
import { RequestValidationError } from "./validation.js";

const SECRET = "SECRET-marker-do-not-leak";

function keysOf<Code extends string>(table: Record<Code, unknown>): Code[] {
  return Object.keys(table) as Code[];
}

describe("resolveApiError", () => {
  it("maps a validation error to 400 with its fields", () => {
    const fields = [{ path: "body.text", code: "too_big" }];

    expect(resolveApiError(new RequestValidationError(fields))).toEqual({
      status: 400,
      code: "validation_failed",
      message: "The request is not valid.",
      fields,
      logLevel: "warn",
    });
  });

  describe.each(keysOf(SEND_MESSAGE_ERROR_MAPPING))("SendMessageError %s", (code) => {
    it("resolves to its table entry with a fixed message", () => {
      const mapping = SEND_MESSAGE_ERROR_MAPPING[code];

      const resolved = resolveApiError(new SendMessageError(code));

      expect(resolved).toEqual({
        status: mapping.status,
        code: mapping.code,
        message: mapping.message,
        logLevel: "warn",
      });
    });
  });

  describe.each(keysOf(REPOSITORY_ERROR_MAPPING))("RepositoryError %s", (code) => {
    it("resolves to its table entry and never carries the id or cause", () => {
      const mapping = REPOSITORY_ERROR_MAPPING[code];
      // A prefixed id is the one caller text a RepositoryError message may hold.
      const error = new RepositoryError(code, "conv_SECRETid");
      Object.assign(error, { cause: new Error(SECRET) });

      const resolved = resolveApiError(error);

      expect(resolved).toEqual({
        status: mapping.status,
        code: mapping.code,
        message: mapping.message,
        logLevel: mapping.status === 500 ? "error" : "warn",
      });
      expect(JSON.stringify(resolved)).not.toContain("SECRETid");
      expect(JSON.stringify(resolved)).not.toContain(SECRET);
    });
  });

  describe("run errors", () => {
    it("maps an unknown run to 404 run_not_found with fixed text", () => {
      expect(resolveApiError(new RepositoryError("run_not_found", "run_SECRETid"))).toEqual({
        status: 404,
        code: "run_not_found",
        message: "Run not found.",
        logLevel: "warn",
      });
    });

    it("maps a second active run to the 409 conversation_busy of the send route", () => {
      expect(resolveApiError(new RepositoryError("run_already_active", "conv_abc"))).toEqual({
        status: 409,
        code: "conversation_busy",
        message: SEND_MESSAGE_ERROR_MAPPING.conversation_busy.message,
        logLevel: "warn",
      });
    });

    it.each(["invalid_run", "illegal_run_transition"] as const)(
      "hides %s behind internal_error: it is a programming error, not a client mistake",
      (code) => {
        expect(resolveApiError(new RepositoryError(code))).toMatchObject({
          status: 500,
          code: "internal_error",
          message: "Internal server error",
          logLevel: "error",
        });
      },
    );
  });

  it("answers internal_error with the generic text for storage defects", () => {
    const resolved = resolveApiError(new RepositoryError("corrupt_row", "msg_abc"));

    expect(resolved).toMatchObject({
      status: 500,
      code: "internal_error",
      message: "Internal server error",
      logLevel: "error",
    });
  });

  it.each([
    ["an unknown SendMessageError code", new SendMessageError("nope" as SendMessageErrorCode)],
    ["an unknown RepositoryError code", new RepositoryError("nope" as RepositoryErrorCode)],
    ["a prototype key as code", new SendMessageError("constructor" as SendMessageErrorCode)],
    ["a prototype key as repository code", new RepositoryError("__proto__" as RepositoryErrorCode)],
    ["a plain Error", new Error(SECRET)],
    ["a string", SECRET],
    ["undefined", undefined],
    ["a lookalike object", { code: "invalid_text" }],
  ])("returns undefined for %s", (_name, error) => {
    expect(resolveApiError(error)).toBeUndefined();
  });
});
