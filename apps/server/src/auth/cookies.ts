// A hand-rolled, tiny cookie layer: one cookie in, one cookie out. The value is a base64url token,
// so no encoding is needed, and anything outside that alphabet is treated as "no cookie".

const SECURE_COOKIE_NAME = "__Host-anton_session";
// Plain-http loopback only: browsers drop a Secure cookie there. Never used for a remote bind.
const LOOPBACK_COOKIE_NAME = "anton_session";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const MS_PER_SECOND = 1000;

export function cookieNameFor(secure: boolean): string {
  return secure ? SECURE_COOKIE_NAME : LOOPBACK_COOKIE_NAME;
}

/** The token in the session cookie, or undefined. A repeated or malformed cookie is "absent". */
export function readSessionCookie(
  header: string | string[] | undefined,
  secure: boolean,
): string | undefined {
  if (typeof header !== "string") return undefined;
  const wanted = cookieNameFor(secure);
  const matches: string[] = [];
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === wanted) matches.push(part.slice(separator + 1).trim());
  }
  const [only] = matches;
  return matches.length === 1 && only !== undefined && TOKEN_PATTERN.test(only) ? only : undefined;
}

/** `__Host-` needs Secure, Path=/ and no Domain, so a sibling host cannot set or shadow it. */
export function sessionSetCookie(token: string, secure: boolean, maxAgeMs: number): string {
  const attributes = [
    `${cookieNameFor(secure)}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${String(Math.max(0, Math.floor(maxAgeMs / MS_PER_SECOND)))}`,
  ];
  if (secure) attributes.push("Secure");
  return attributes.join("; ");
}

export function clearSessionCookie(secure: boolean): string {
  const attributes = [
    `${cookieNameFor(secure)}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    "Max-Age=0",
  ];
  if (secure) attributes.push("Secure");
  return attributes.join("; ");
}
