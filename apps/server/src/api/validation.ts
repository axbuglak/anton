import type { z } from "zod";

export interface ValidationField {
  readonly path: string;
  readonly code: string;
}

/** A request failed schema validation. Carries paths and issue codes only, never submitted values. */
export class RequestValidationError extends Error {
  readonly code = "validation_failed";
  readonly fields: readonly ValidationField[];

  constructor(fields: readonly ValidationField[]) {
    super("The request is not valid.");
    // Not enumerable, so an error has no own properties beyond its documented fields.
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.fields = fields;
  }
}

const MAX_FIELDS = 10;
const SAFE_PATH_SEGMENT = /^[A-Za-z0-9_]{1,40}$/;
const UNSAFE_SEGMENT_PLACEHOLDER = "?";

type RequestPart = "body" | "params" | "query";

// A key name comes from the client (an unknown property, a record key), so it is echoed only
// when it is plain. Symbols cannot come from JSON but are handled so the type stays total.
function toSafeSegment(segment: PropertyKey): string {
  const text = typeof segment === "symbol" ? "" : String(segment);
  return SAFE_PATH_SEGMENT.test(text) ? text : UNSAFE_SEGMENT_PLACEHOLDER;
}

// `unrecognized_keys` lists the offending key names in `issue.keys`. They are never read:
// the path of the object and the code are enough for the client to find the problem.
function toField(part: RequestPart, issue: z.core.$ZodIssue): ValidationField {
  const segments = [part, ...issue.path.map(toSafeSegment)];
  return { path: segments.join("."), code: issue.code };
}

function parseRequestPart<T>(part: RequestPart, schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) {
    return result.data;
  }
  throw new RequestValidationError(
    result.error.issues.slice(0, MAX_FIELDS).map((issue) => toField(part, issue)),
  );
}

/** Throws `RequestValidationError` with paths prefixed `body.`. */
export function parseBody<T>(schema: z.ZodType<T>, value: unknown): T {
  return parseRequestPart("body", schema, value);
}

/** Throws `RequestValidationError` with paths prefixed `params.`. */
export function parseParams<T>(schema: z.ZodType<T>, value: unknown): T {
  return parseRequestPart("params", schema, value);
}

/** Throws `RequestValidationError` with paths prefixed `query.`. */
export function parseQuery<T>(schema: z.ZodType<T>, value: unknown): T {
  return parseRequestPart("query", schema, value);
}
