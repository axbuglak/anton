import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign,
} from "node:crypto";

// Web Push message encryption (RFC 8291, aes128gcm of RFC 8188) and VAPID (RFC 8292) with
// node:crypto only. See ADR-0055 for why this is not the `web-push` package.

const P256 = "prime256v1";
const PUBLIC_KEY_BYTES = 65;
const PRIVATE_KEY_BYTES = 32;
const AUTH_SECRET_BYTES = 16;
const SALT_BYTES = 16;
export const RECORD_SIZE = 4096;
/** One record: header 86 bytes, delimiter 1, tag 16. Our payloads are far smaller. */
export const MAX_PLAINTEXT_BYTES = 3900;
const LAST_RECORD_DELIMITER = Buffer.from([0x02]);
const VAPID_LIFETIME_SECONDS = 12 * 60 * 60;

export type PushCryptoErrorCode = "invalid_keys" | "payload_too_large";

export class PushCryptoError extends Error {
  constructor(readonly code: PushCryptoErrorCode) {
    super("Web Push cryptography failed");
    this.name = "PushCryptoError";
  }
}

export function base64urlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** Strict unpadded base64url: anything else is refused, never guessed at. */
export function base64urlDecode(text: string): Buffer | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  return Buffer.from(text, "base64url");
}

function ecdhWithPrivate(privateKey: Buffer): ReturnType<typeof createECDH> {
  const ecdh = createECDH(P256);
  ecdh.setPrivateKey(privateKey);
  return ecdh;
}

export interface EncryptInput {
  readonly plaintext: Uint8Array;
  /** The browser's `p256dh`: 65 bytes, base64url. */
  readonly userAgentPublicKey: string;
  /** The browser's `auth`: 16 bytes, base64url. */
  readonly authSecret: string;
  /** Test hooks. Real sends leave both out. */
  readonly salt?: Buffer;
  readonly senderPrivateKey?: Buffer;
}

export function encryptWebPushPayload(input: EncryptInput): Buffer {
  if (input.plaintext.length > MAX_PLAINTEXT_BYTES) throw new PushCryptoError("payload_too_large");
  const uaPublic = base64urlDecode(input.userAgentPublicKey);
  const authSecret = base64urlDecode(input.authSecret);
  if (
    uaPublic?.length !== PUBLIC_KEY_BYTES ||
    uaPublic[0] !== 0x04 ||
    authSecret?.length !== AUTH_SECRET_BYTES
  ) {
    throw new PushCryptoError("invalid_keys");
  }
  const salt = input.salt ?? randomBytes(SALT_BYTES);
  const sender = createECDH(P256);
  if (input.senderPrivateKey === undefined) sender.generateKeys();
  else sender.setPrivateKey(input.senderPrivateKey);
  const senderPublic = sender.getPublicKey();
  let shared: Buffer;
  try {
    shared = sender.computeSecret(uaPublic);
  } catch {
    // Not a point on the curve.
    throw new PushCryptoError("invalid_keys");
  }
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPublic, senderPublic]);
  const inputKeyMaterial = Buffer.from(hkdfSync("sha256", shared, authSecret, keyInfo, 32));
  const contentKey = Buffer.from(
    hkdfSync("sha256", inputKeyMaterial, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16),
  );
  const nonce = Buffer.from(
    hkdfSync("sha256", inputKeyMaterial, salt, Buffer.from("Content-Encoding: nonce\0"), 12),
  );
  const cipher = createCipheriv("aes-128-gcm", contentKey, nonce);
  const encrypted = Buffer.concat([
    cipher.update(Buffer.concat([Buffer.from(input.plaintext), LAST_RECORD_DELIMITER])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(SALT_BYTES + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, SALT_BYTES);
  header.writeUInt8(senderPublic.length, SALT_BYTES + 4);
  return Buffer.concat([header, senderPublic, encrypted]);
}

export interface VapidKeys {
  readonly publicKey: string;
  readonly privateKey: string;
}

/** Node drops leading zero bytes of a private scalar (about 1 key in 256): restore exactly 32. */
export function padScalar(scalar: Buffer): Buffer {
  return Buffer.concat([Buffer.alloc(PRIVATE_KEY_BYTES), scalar]).subarray(-PRIVATE_KEY_BYTES);
}

/** A fresh application server key pair, as unpadded base64url (the formats browsers use). */
export function generateVapidKeyPair(): VapidKeys {
  const ecdh = createECDH(P256);
  ecdh.generateKeys();
  return {
    publicKey: base64urlEncode(ecdh.getPublicKey()),
    privateKey: base64urlEncode(padScalar(ecdh.getPrivateKey())),
  };
}

/** The public key of a private one, or undefined when the private key is not a valid scalar. */
export function derivePublicKey(privateKey: string): string | undefined {
  const bytes = base64urlDecode(privateKey);
  if (bytes?.length !== PRIVATE_KEY_BYTES) return undefined;
  try {
    return base64urlEncode(ecdhWithPrivate(bytes).getPublicKey());
  } catch {
    return undefined;
  }
}

export interface VapidHeaderInput extends VapidKeys {
  /** `mailto:` or `https:` contact for the push service operator. */
  readonly subject: string;
  /** The push endpoint's origin. */
  readonly audience: string;
  readonly nowSeconds: number;
}

/** `Authorization: vapid t=<ES256 JWT>, k=<public key>` (RFC 8292). */
export function createVapidAuthorization(input: VapidHeaderInput): string {
  const publicBytes = base64urlDecode(input.publicKey);
  const privateBytes = base64urlDecode(input.privateKey);
  if (publicBytes?.length !== PUBLIC_KEY_BYTES || privateBytes?.length !== PRIVATE_KEY_BYTES) {
    throw new PushCryptoError("invalid_keys");
  }
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const signingInput = `${encode({ typ: "JWT", alg: "ES256" })}.${encode({
    aud: input.audience,
    exp: input.nowSeconds + VAPID_LIFETIME_SECONDS,
    sub: input.subject,
  })}`;
  const key = createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: base64urlEncode(publicBytes.subarray(1, 33)),
      y: base64urlEncode(publicBytes.subarray(33, 65)),
      d: base64urlEncode(privateBytes),
    },
    format: "jwk",
  });
  // JWS ES256 wants the raw r||s form, not DER.
  const signature = sign("sha256", Buffer.from(signingInput), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${signingInput}.${base64urlEncode(signature)}, k=${input.publicKey}`;
}
