import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseBody, parseParams, parseQuery, RequestValidationError } from "./validation.js";

const SECRET = "SECRET-marker-do-not-leak";

const schema = z.strictObject({
  text: z.string().max(5),
  nested: z.strictObject({ count: z.number().int() }).optional(),
  tags: z.array(z.string()).optional(),
  labels: z.record(z.string(), z.number()).optional(),
});

function captureValidationError(run: () => unknown): RequestValidationError {
  try {
    run();
  } catch (error) {
    if (error instanceof RequestValidationError) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected a RequestValidationError");
}

/** Everything a logger or serializer could reach, including own property names. */
function exposedText(error: RequestValidationError): string {
  return [
    error.message,
    error.stack ?? "",
    JSON.stringify(error.fields),
    JSON.stringify(error, Object.getOwnPropertyNames(error)),
  ].join("\n");
}

describe("parse helpers", () => {
  it("returns the parsed value when it is valid", () => {
    expect(parseBody(schema, { text: "hi" })).toEqual({ text: "hi" });
    expect(parseParams(z.object({ id: z.string() }), { id: "a" })).toEqual({ id: "a" });
    expect(parseQuery(z.object({ limit: z.coerce.number() }), { limit: "5" })).toEqual({
      limit: 5,
    });
  });

  it.each([
    ["body", parseBody, "body."],
    ["params", parseParams, "params."],
    ["query", parseQuery, "query."],
  ] as const)("prefixes %s paths", (_name, parse, prefix) => {
    const error = captureValidationError(() => parse(schema, { text: 1 }));

    expect(error.fields).toEqual([{ path: `${prefix}text`, code: "invalid_type" }]);
  });

  it("uses the bare part name when the root value is invalid", () => {
    const error = captureValidationError(() => parseBody(schema, "nope"));

    expect(error.fields).toEqual([{ path: "body", code: "invalid_type" }]);
  });

  it("joins nested object and numeric array segments with dots", () => {
    const error = captureValidationError(() =>
      parseBody(schema, { text: "ok", nested: { count: "x" }, tags: ["a", 2] }),
    );

    expect(error.fields).toEqual(
      expect.arrayContaining([
        { path: "body.nested.count", code: "invalid_type" },
        { path: "body.tags.1", code: "invalid_type" },
      ]),
    );
  });

  it("reports the code and not the submitted value", () => {
    const error = captureValidationError(() => parseBody(schema, { text: SECRET }));

    expect(error.fields).toEqual([{ path: "body.text", code: "too_big" }]);
    expect(exposedText(error)).not.toContain(SECRET);
  });

  it("does not name unrecognized keys", () => {
    const error = captureValidationError(() => parseBody(schema, { text: "ok", [SECRET]: 1 }));

    expect(error.fields).toEqual([{ path: "body", code: "unrecognized_keys" }]);
    expect(exposedText(error)).not.toContain(SECRET);
  });

  it("does not name unrecognized keys of a nested object", () => {
    const error = captureValidationError(() =>
      parseBody(schema, { text: "ok", nested: { count: 1, [SECRET]: 1 } }),
    );

    expect(error.fields).toEqual([{ path: "body.nested", code: "unrecognized_keys" }]);
  });

  it.each([
    ["spaces", `${SECRET} key`],
    ["newline", `a\nb ${SECRET}`],
    ["dot", `a.b.${SECRET}`],
    ["too long", "k".repeat(41)],
    ["non ASCII", "ключ"],
    ["empty", ""],
  ])("replaces a hostile record key (%s) with a placeholder", (_name, key) => {
    const error = captureValidationError(() =>
      parseBody(schema, { text: "ok", labels: { [key]: "x" } }),
    );

    expect(error.fields).toEqual([{ path: "body.labels.?", code: "invalid_type" }]);
    expect(exposedText(error)).not.toContain(SECRET);
  });

  it("keeps a plain record key", () => {
    const error = captureValidationError(() =>
      parseBody(schema, { text: "ok", labels: { good_key_1: "x" } }),
    );

    expect(error.fields).toEqual([{ path: "body.labels.good_key_1", code: "invalid_type" }]);
  });

  it("reports at most 10 fields", () => {
    const wide = z.object(
      Object.fromEntries(
        Array.from({ length: 15 }, (_, index) => [`f${String(index)}`, z.string()]),
      ),
    );

    const error = captureValidationError(() => parseBody(wide, {}));

    expect(error.fields).toHaveLength(10);
  });

  it("has a fixed message and no own enumerable properties beyond its fields", () => {
    const error = captureValidationError(() => parseBody(schema, { text: SECRET }));

    expect(error.message).toBe("The request is not valid.");
    expect(error.code).toBe("validation_failed");
    expect(Object.keys(error).sort()).toEqual(["code", "fields"]);
  });
});
