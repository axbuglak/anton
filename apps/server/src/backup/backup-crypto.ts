import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { BackupError } from "./backup-error.js";

// AES-256-GCM from node:crypto, no dependency. The key comes from the environment at run time and
// is never written to the backup or the manifest. Stored layout: iv (12) | tag (16) | ciphertext.
// Two keys are derived from it with HKDF, one per purpose, so the master key is never used raw.
// The AAD binds each ciphertext to its backup id and relative path, so a swap of two files or of
// a file between backups fails authentication.
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const FILE_KEY_INFO = "anton-backup-v1-file";
const MANIFEST_KEY_INFO = "anton-backup-v1-manifest";

export const BACKUP_KEY_ENV = "ANTON_BACKUP_KEY";

/** The key is 32 random bytes as 64 hex characters, for example `openssl rand -hex 32`. */
export function parseBackupKey(value: string | undefined): Buffer {
  if (value === undefined || value === "") {
    throw new BackupError("key_missing");
  }
  if (!KEY_HEX_PATTERN.test(value)) {
    throw new BackupError("key_invalid");
  }
  return Buffer.from(value, "hex");
}

const derive = (key: Buffer, info: string): Buffer =>
  Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), info, KEY_BYTES));

const aad = (backupId: string, path: string): Buffer => Buffer.from(`${backupId}\0${path}`, "utf8");

export function encryptBytes(key: Buffer, plain: Buffer, backupId: string, path: string): Buffer {
  if (key.length !== KEY_BYTES) {
    throw new BackupError("key_invalid");
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", derive(key, FILE_KEY_INFO), iv);
  cipher.setAAD(aad(backupId, path));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

export function decryptBytes(key: Buffer, stored: Buffer, backupId: string, path: string): Buffer {
  if (stored.length < IV_BYTES + TAG_BYTES) {
    throw new BackupError("decrypt_failed");
  }
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      derive(key, FILE_KEY_INFO),
      stored.subarray(0, IV_BYTES),
    );
    decipher.setAAD(aad(backupId, path));
    decipher.setAuthTag(stored.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([
      decipher.update(stored.subarray(IV_BYTES + TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
    // A wrong key and a tampered or swapped file look the same on purpose.
    throw new BackupError("decrypt_failed");
  }
}

/** HMAC-SHA256 over the canonical manifest text (with `manifestMac` set to null). */
export function macManifest(key: Buffer, canonicalManifest: string): string {
  return createHmac("sha256", derive(key, MANIFEST_KEY_INFO))
    .update(canonicalManifest)
    .digest("hex");
}

export function manifestMacMatches(key: Buffer, canonicalManifest: string, mac: string): boolean {
  const expected = Buffer.from(macManifest(key, canonicalManifest), "hex");
  const given = Buffer.from(mac, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}
