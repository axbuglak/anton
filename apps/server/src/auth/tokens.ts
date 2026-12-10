import { createHash, randomBytes } from "node:crypto";

// 256 bits for a session, 192 for the setup token (shorter to type, still far beyond guessing).
const SESSION_TOKEN_BYTES = 32;
const SETUP_TOKEN_BYTES = 24;

/** A fresh opaque session token (base64url). Shown once, then only its hash is kept. */
export function generateSessionToken(): string {
  return randomBytes(SESSION_TOKEN_BYTES).toString("base64url");
}

export function generateSetupToken(): string {
  return randomBytes(SETUP_TOKEN_BYTES).toString("base64url");
}

/**
 * SHA-256 hex. A fast hash is right here: the input has 192 or more bits of entropy from a CSPRNG,
 * so there is nothing to brute-force and a slow password hash would only cost time per request.
 */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
