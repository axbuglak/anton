export const REDACTED = "[REDACTED]";

// Credentials, plus the bodies that must never be logged by default (NFR-005).
const SENSITIVE_KEYS = [
  "apiKey",
  "api_key",
  "authorization",
  "cookie",
  "password",
  "token",
  "secret",
  "prompt",
  "noteBody",
  "emailBody",
];

// Header names are not valid identifiers, so they need bracket notation in a redact path.
const SENSITIVE_HEADERS = ["set-cookie", "x-api-key"];

const MAX_NESTING_DEPTH = 3;

function pathsAtEveryDepth(accessor: string): string[] {
  const wildcardPrefixes = Array.from({ length: MAX_NESTING_DEPTH }, (_, depth) =>
    "*.".repeat(depth),
  );
  return wildcardPrefixes.map((prefix) => `${prefix}${accessor}`);
}

/**
 * Covers each key at the top level and up to three levels deep (for example
 * `req.headers.authorization`). Deeper nesting is not redacted, so log flat fields.
 */
export const REDACT_PATHS: readonly string[] = [
  ...SENSITIVE_KEYS.flatMap(pathsAtEveryDepth),
  ...SENSITIVE_HEADERS.flatMap((header) => pathsAtEveryDepth(`["${header}"]`)),
];
