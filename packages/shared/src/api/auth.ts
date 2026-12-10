import { z } from "zod";
import { MAX_SESSION_LABEL_LENGTH, SESSION_KINDS } from "@anton/domain";

// Client authentication over HTTP (P5-06, ADR-0042). No response here carries a token hash. A
// session token is returned exactly once: by pairing for the browser it travels in an HttpOnly
// cookie (not in the body), and by `POST /auth/sessions` for a bearer client (in the body).

/** Sent by the web client on every request. Not a secret: a cross-site form cannot set it. */
export const CLIENT_HEADER_NAME = "X-Anton-Client";
export const CLIENT_HEADER_VALUE = "web";

export const MAX_SETUP_TOKEN_LENGTH = 128;
export const sessionIdSchema = z.string().regex(/^ses_[A-Za-z0-9]{1,64}$/);

export const authStatusSchema = z.strictObject({
  mode: z.enum(["localhost-dev", "required"]),
  /** An owner exists, so pairing is closed. */
  paired: z.boolean(),
  authenticated: z.boolean(),
});
export type AuthStatus = z.infer<typeof authStatusSchema>;

export const pairRequestSchema = z.strictObject({
  token: z.string().min(1).max(MAX_SETUP_TOKEN_LENGTH),
  label: z.string().trim().min(1).max(MAX_SESSION_LABEL_LENGTH).optional(),
});
export type PairRequest = z.infer<typeof pairRequestSchema>;

export const createSessionRequestSchema = z.strictObject({
  kind: z.literal("bearer"),
  label: z.string().trim().min(1).max(MAX_SESSION_LABEL_LENGTH),
});
export type CreateSessionRequest = z.infer<typeof createSessionRequestSchema>;

export const sessionDtoSchema = z.strictObject({
  id: sessionIdSchema,
  kind: z.enum(SESSION_KINDS),
  /** Chosen by the client: untrusted display text. */
  label: z.string(),
  createdAt: z.string(),
  lastSeenAt: z.string(),
  expiresAt: z.string(),
  current: z.boolean(),
});
export type SessionDto = z.infer<typeof sessionDtoSchema>;

export const sessionListSchema = z.strictObject({ items: z.array(sessionDtoSchema) });
export type SessionList = z.infer<typeof sessionListSchema>;

export const createdSessionSchema = z.strictObject({
  session: sessionDtoSchema,
  /** Shown once. Only its hash is stored. */
  token: z.string(),
});
export type CreatedSession = z.infer<typeof createdSessionSchema>;

export const okResponseSchema = z.strictObject({ ok: z.literal(true) });
export type OkResponse = z.infer<typeof okResponseSchema>;

export const pairResponseSchema = z.strictObject({ session: sessionDtoSchema });
export type PairResponse = z.infer<typeof pairResponseSchema>;
