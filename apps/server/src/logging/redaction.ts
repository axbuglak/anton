export const REDACTED = "[REDACTED]";

/**
 * Keys whose values are never logged: credentials, plus the bodies that must not be logged by
 * default (NFR-005). Matching ignores case, dashes and underscores, so `Api-Key` and `API_KEY`
 * match `apiKey`. A key that merely contains one of these (`tokenCount`) is not matched.
 */
export const SENSITIVE_KEY_NAMES: readonly string[] = [
  "apiKey",
  "xApiKey",
  "xAuthToken",
  "authorization",
  "proxyAuthorization",
  "cookie",
  "setCookie",
  "password",
  "passwd",
  "token",
  "accessToken",
  "refreshToken",
  "secret",
  "clientSecret",
  "privateKey",
  "prompt",
  "noteBody",
  "emailBody",
];
