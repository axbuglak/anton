import type { AuthStore, Clock } from "@anton/domain";
import { SETUP_TOKEN_LIFETIME_MS } from "./register-auth.js";
import { generateSetupToken, hashToken } from "./tokens.js";

/** The marker line is fixed, so an operator can find it and a log filter can drop it. */
export const SETUP_TOKEN_LINE_PREFIX = "ANTON SETUP TOKEN: ";

/**
 * In `required` mode with no active session (first start, or every session ended): makes a fresh one-time setup token, stores only its
 * SHA-256 hash with an expiry, and hands the raw token to `show` ONCE. This is the single place
 * in the system where a secret is shown; `show` writes to stdout, not to the logger. A restart
 * before pairing replaces the token. Returns false (and shows nothing) while a session is active.
 */
export function announceSetupToken(deps: {
  readonly store: AuthStore;
  readonly clock: Clock;
  readonly show: (line: string) => void;
}): boolean {
  if (deps.store.hasActiveWebSession()) return false;
  const token = generateSetupToken();
  const expiresAt = new Date(deps.clock.now().getTime() + SETUP_TOKEN_LIFETIME_MS).toISOString();
  if (!deps.store.issueSetupToken({ tokenHash: hashToken(token), expiresAt })) return false;
  deps.show(
    `${SETUP_TOKEN_LINE_PREFIX}${token} (single use, valid until ${expiresAt}). Enter it in the web app to pair this server.`,
  );
  return true;
}
