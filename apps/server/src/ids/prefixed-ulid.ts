import { randomBytes } from "node:crypto";

// Crockford base32, as the ULID spec defines it.
const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const BITS_PER_CHAR = 5n;
const CHAR_MASK = 31n;
const BITS_PER_BYTE = 8n;
const TIMESTAMP_CHARS = 10;
const RANDOM_CHARS = 16;
const RANDOM_BYTES = 10;

export interface UlidSources {
  readonly now: () => number;
  readonly randomBytes: (size: number) => Uint8Array;
}

const DEFAULT_SOURCES: UlidSources = { now: () => Date.now(), randomBytes };

function encodeBase32(value: bigint, length: number): string {
  let encoded = "";
  let remaining = value;
  for (let index = 0; index < length; index += 1) {
    encoded = CROCKFORD_BASE32.charAt(Number(remaining & CHAR_MASK)) + encoded;
    remaining >>= BITS_PER_CHAR;
  }
  return encoded;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  return bytes.reduce((total, byte) => (total << BITS_PER_BYTE) | BigInt(byte), 0n);
}

/**
 * 26-character, time-sortable ID. Two IDs from the same millisecond are unique but not ordered,
 * which is fine for request and entity IDs.
 */
export function ulid(sources: UlidSources = DEFAULT_SOURCES): string {
  const timestamp = encodeBase32(BigInt(sources.now()), TIMESTAMP_CHARS);
  const randomness = encodeBase32(bytesToBigInt(sources.randomBytes(RANDOM_BYTES)), RANDOM_CHARS);
  return timestamp + randomness;
}

/** Project ID convention: a short prefix naming the entity, then a ULID (for example `req_01J...`). */
export function prefixedUlid(prefix: string, sources: UlidSources = DEFAULT_SOURCES): string {
  return `${prefix}_${ulid(sources)}`;
}
