import { REDACTED, SENSITIVE_KEY_NAMES } from "./redaction.js";

export const TRUNCATED = "[TRUNCATED]";
export const CIRCULAR = "[CIRCULAR]";

const MAX_DEPTH = 8;
const MAX_STRING_LENGTH = 2_000;
const MAX_ARRAY_ITEMS = 50;
const MIN_SECRET_LENGTH = 6;

/** `Api-Key`, `API_KEY` and `apiKey` all become `apikey`. */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_\s]/g, "");
}

const NORMALIZED_SENSITIVE_KEYS = new Set(SENSITIVE_KEY_NAMES.map(normalizeKey));

export interface SanitizeOptions {
  /** Exact secret values (for example the gateway key) to mask wherever they appear in a string. */
  readonly secretValues: readonly string[];
}

function maskSecrets(text: string, secretValues: readonly string[]): string {
  // Mask first: cutting first could leave a prefix of a secret that straddles the cut unmasked.
  const masked = secretValues.reduce((value, secret) => value.split(secret).join(REDACTED), text);
  return masked.length > MAX_STRING_LENGTH ? `${masked.slice(0, MAX_STRING_LENGTH)}…` : masked;
}

function sanitizeError(
  error: Error,
  options: SanitizeOptions,
  depth: number,
  seen: WeakSet<object>,
) {
  return {
    type: error.name,
    message: maskSecrets(error.message, options.secretValues),
    // Stack traces can embed argument values, so they are masked like any other string.
    stack: error.stack ? maskSecrets(error.stack, options.secretValues) : undefined,
    ...(error.cause === undefined
      ? {}
      : { cause: sanitizeValue(error.cause, options, depth + 1, seen) }),
  };
}

function sanitizeValue(
  value: unknown,
  options: SanitizeOptions,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (typeof value === "string") {
    return maskSecrets(value, options.secretValues);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (seen.has(value)) {
    return CIRCULAR;
  }
  // Past the depth limit the subtree is dropped, never written as is.
  if (depth >= MAX_DEPTH) {
    return TRUNCATED;
  }
  seen.add(value);

  if (value instanceof Error) {
    return sanitizeError(value, options, depth, seen);
  }
  if (Array.isArray(value)) {
    return (value as unknown[])
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => sanitizeValue(item, options, depth + 1, seen));
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    sanitized[key] = NORMALIZED_SENSITIVE_KEYS.has(normalizeKey(key))
      ? REDACTED
      : sanitizeValue(child, options, depth + 1, seen);
  }
  return sanitized;
}

const UNPARSEABLE_LINE = '{"level":"error","msg":"log line dropped: not valid JSON"}\n';

/**
 * Sanitizes one finished JSON log line. If the line cannot be parsed it is replaced, never
 * written as is, so a bug here cannot turn into a leak.
 */
export function sanitizeJsonLine(line: string, options: SanitizeOptions): string {
  try {
    const parsed: unknown = JSON.parse(line);
    return `${JSON.stringify(sanitizeLogFields(parsed, options))}\n`;
  } catch {
    return UNPARSEABLE_LINE;
  }
}

/**
 * Returns a copy of a log object that is safe to write: sensitive keys are redacted at any
 * depth and in any casing, known secret values are masked inside strings, and anything too deep,
 * too long or circular is cut. Pure, so it is tested without a logger.
 */
export function sanitizeLogFields(fields: unknown, options: SanitizeOptions): unknown {
  const usableSecrets = options.secretValues.filter((secret) => secret.length >= MIN_SECRET_LENGTH);
  return sanitizeValue(fields, { secretValues: usableSecrets }, 0, new WeakSet());
}
