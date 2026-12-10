import { z } from "zod";

export const MANIFEST_FILE_NAME = "manifest.json";
export const MANIFEST_FORMAT = 1;
export const DATABASE_FILE_NAME = "anton.sqlite";
export const CONFIG_FILE_NAME = "config.json";
export const VAULT_DIRECTORY_NAME = "vault";
export const ENCRYPTED_SUFFIX = ".enc";

// Relative, forward-slash, no empty or dot segments. Restore writes only below a directory it
// chose, so a manifest can never name a file outside it.
const SAFE_SEGMENT = /^(?!\.{1,2}$)[^/\\\0\n\r]+$/;
const relativePath = z
  .string()
  .min(1)
  .max(1024)
  .refine((path) => path.split("/").every((segment) => SAFE_SEGMENT.test(segment)), {
    error: "unsafe path",
  });

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const utcIso = z.iso.datetime();

export const MAX_MANIFEST_FILES = 10_000;
/** Per-file cap: restore decrypts and verifies whole files in memory. */
export const MAX_FILE_BYTES = 512 * 1024 * 1024;

export const manifestSchema = z.strictObject({
  format: z.literal(MANIFEST_FORMAT),
  /** Random id of this backup, bound into every ciphertext as AAD. */
  backupId: z.string().regex(/^[0-9a-f]{32}$/),
  createdAt: utcIso,
  antonVersion: z.string().min(1).max(64),
  nodeVersion: z.string().min(1).max(64),
  /** Highest applied migration version in the backed-up database. */
  schemaVersion: z.number().int().min(1),
  migrations: z.array(z.strictObject({ version: z.number().int().min(1), checksum: sha256Hex })),
  encrypted: z.boolean(),
  includesVault: z.boolean(),
  /** Whether auth sessions are in the database. Always false: they are cleared (ADR-0061). */
  includesAuthSessions: z.literal(false),
  /** sha256 and size of each stored file (the encrypted bytes when encrypted). */
  files: z
    .array(
      z.strictObject({
        path: relativePath,
        sha256: sha256Hex,
        bytes: z.number().int().min(0).max(MAX_FILE_BYTES),
      }),
    )
    .max(MAX_MANIFEST_FILES),
  /** HMAC-SHA256 of this manifest with the derived key; null when unencrypted. */
  manifestMac: sha256Hex.nullable(),
  /** Row count of every table in the backed-up database, taken from one consistent snapshot. */
  rowCounts: z.record(z.string().min(1), z.number().int().min(0)),
});

export type BackupManifest = z.infer<typeof manifestSchema>;
