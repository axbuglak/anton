import { createHash, createHmac, timingSafeEqual } from "node:crypto";

// Callback data is the only thing a button carries. Telegram caps it at 64 bytes (needs
// re-verification against the current Bot API docs) and it comes back from a client, so it is
// UNTRUSTED. It holds the approval id (without the fixed `apr_` prefix), a decision code and an
// 8 hex character MAC bound to the approval's stored argument hash. The decision itself is taken
// from the stored approval and the normal approval service, never from this text.

export const MAX_CALLBACK_DATA_BYTES = 64;
const MAC_HEX_CHARS = 8;
const APPROVAL_PREFIX = "apr_";
const CALLBACK_PATTERN = /^a:([A-Za-z0-9]{1,51}):([yn]):([0-9a-f]{8})$/;

export type ButtonDecision = "approve" | "reject";

export interface TelegramKeys {
  /** Binds a button to one approval, one decision and the approval's stored hash. */
  readonly macKey: Buffer;
  /** Hashes a sender id for the audit trail (never the id itself). */
  readonly senderKey: Buffer;
}

/** Keys derived from the token, so no extra secret has to be configured and none is stored. */
export function deriveKeys(token: string): TelegramKeys {
  const root = createHash("sha256").update(`anton-telegram-v1:${token}`).digest();
  const derive = (label: string): Buffer => createHmac("sha256", root).update(label).digest();
  return { macKey: derive("callback-mac"), senderKey: derive("sender-hash") };
}

function macOf(
  key: Buffer,
  approvalId: string,
  decision: ButtonDecision,
  argumentsHash: string,
): string {
  return createHmac("sha256", key)
    .update(`${approvalId}|${decision}|${argumentsHash}`)
    .digest("hex")
    .slice(0, MAC_HEX_CHARS);
}

/** Undefined when the id does not fit (the message is then sent without buttons). */
export function encodeApprovalCallback(
  key: Buffer,
  approvalId: string,
  decision: ButtonDecision,
  argumentsHash: string,
): string | undefined {
  if (!approvalId.startsWith(APPROVAL_PREFIX)) return undefined;
  const suffix = approvalId.slice(APPROVAL_PREFIX.length);
  const data = `a:${suffix}:${decision === "approve" ? "y" : "n"}:${macOf(key, approvalId, decision, argumentsHash)}`;
  if (!CALLBACK_PATTERN.test(data) || Buffer.byteLength(data, "utf8") > MAX_CALLBACK_DATA_BYTES) {
    return undefined;
  }
  return data;
}

export interface DecodedCallback {
  readonly approvalId: string;
  readonly decision: ButtonDecision;
  readonly mac: string;
}

/** Strict: anything that is not exactly the shape above is undefined. */
export function decodeApprovalCallback(data: string): DecodedCallback | undefined {
  if (Buffer.byteLength(data, "utf8") > MAX_CALLBACK_DATA_BYTES) return undefined;
  const match = CALLBACK_PATTERN.exec(data);
  if (match === null) return undefined;
  const [, suffix, code, mac] = match;
  if (suffix === undefined || code === undefined || mac === undefined) return undefined;
  return {
    approvalId: `${APPROVAL_PREFIX}${suffix}`,
    decision: code === "y" ? "approve" : "reject",
    mac,
  };
}

/** Constant time. The hash is the STORED one of the approval being decided right now. */
export function verifyApprovalCallback(
  key: Buffer,
  decoded: DecodedCallback,
  storedArgumentsHash: string,
): boolean {
  const expected = Buffer.from(
    macOf(key, decoded.approvalId, decoded.decision, storedArgumentsHash),
    "utf8",
  );
  const given = Buffer.from(decoded.mac, "utf8");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** A keyed hash of a numeric sender id: the audit trail never holds the id. */
export function hashSender(key: Buffer, senderId: number): string {
  return createHmac("sha256", key)
    .update(`sender:${String(senderId)}`)
    .digest("hex");
}
