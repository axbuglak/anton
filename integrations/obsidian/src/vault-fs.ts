export interface NoteStat {
  /** Vault-relative, `/` separated, NFC. */
  readonly path: string;
  readonly sizeBytes: number;
  /** UTC ISO string. */
  readonly modifiedAt: string;
}

export interface NoteContent extends NoteStat {
  readonly content: string;
}

/**
 * Read-only access to the Obsidian vault. Every method takes vault-relative paths and throws
 * `VaultError`. Implementations must route every path through `resolveVaultPath`.
 */
export interface VaultFs {
  /** Markdown notes the policy allows, sorted by path. Never reads note bodies. */
  listNotes(): Promise<readonly NoteStat[]>;
  statNote(path: string): Promise<NoteStat>;
  readNote(path: string): Promise<NoteContent>;
}
