// Redaction for the gateway probe. Everything the probe writes to disk passes through here,
// because a gateway can echo the key or account details back inside an error body.

const REDACTED = "[REDACTED]";
const MIN_LONG_TOKEN_LENGTH = 32;
const MAX_INLINE_STRING_LENGTH = 200;

// Model names are long but harmless, and the ADR needs them verbatim.
const MODEL_NAME_HINT = /claude|sonnet|haiku|opus|model/i;
const SENSITIVE_HEADER_NAME = /cookie|token|secret|api-key|apikey|authorization|spend/i;

const BEARER_TOKEN = /Bearer\s+[^\s"',;]+/gi;
const EMAIL_ADDRESS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const JSON_WEB_TOKEN = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
const LONG_OPAQUE_TOKEN = new RegExp(`[A-Za-z0-9_-]{${MIN_LONG_TOKEN_LENGTH},}`, "g");

/** The spellings of a secret that can show up in a URL, a JSON string or a basic-auth header. */
function secretVariants(secret) {
  const buffer = Buffer.from(secret);
  const variants = [
    secret,
    encodeURIComponent(secret),
    JSON.stringify(secret).slice(1, -1),
    buffer.toString("base64"),
    buffer.toString("base64url"),
  ];
  return variants.filter((variant) => variant !== "");
}

function looksLikeOpaqueToken(candidate) {
  return !MODEL_NAME_HINT.test(candidate) && /[A-Za-z]/.test(candidate) && /\d/.test(candidate);
}

export function createRedactor(secrets) {
  const literals = [...new Set(secrets.flatMap(secretVariants))].sort(
    (first, second) => second.length - first.length,
  );

  function text(value) {
    let redacted = value;
    for (const literal of literals) {
      redacted = redacted.split(literal).join(REDACTED);
    }
    return redacted
      .replace(BEARER_TOKEN, `Bearer ${REDACTED}`)
      .replace(JSON_WEB_TOKEN, "[REDACTED_JWT]")
      .replace(EMAIL_ADDRESS, "[REDACTED_EMAIL]")
      .replace(LONG_OPAQUE_TOKEN, (token) =>
        looksLikeOpaqueToken(token) ? "[REDACTED_TOKEN]" : token,
      );
  }

  /** Drops credential-bearing response headers and redacts the values that remain. */
  function responseHeaders(headers) {
    return Object.fromEntries(
      Object.entries(headers)
        .filter(([name]) => !SENSITIVE_HEADER_NAME.test(name))
        .map(([name, value]) => [name, text(value)]),
    );
  }

  /** Last line of defense: refuses to let a file be written if a secret survived. */
  function assertClean(content) {
    if (literals.some((literal) => content.includes(literal))) {
      throw new Error("A secret survived redaction, so the file was not written");
    }
  }

  return { text, responseHeaders, assertClean };
}

/** Shows which auth scheme was used without showing the credential. */
export function describeRequestHeaders(headers, redactor) {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      name.toLowerCase() === "authorization" ? `Bearer ${REDACTED}` : redactor.text(value),
    ]),
  );
}

/** Replaces long strings (such as base64 images) so request files stay readable. */
export function shortenLongStrings(value) {
  if (typeof value === "string") {
    return value.length > MAX_INLINE_STRING_LENGTH ? `<${value.length} characters omitted>` : value;
  }
  if (Array.isArray(value)) {
    return value.map(shortenLongStrings);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, shortenLongStrings(inner)]),
    );
  }
  return value;
}
