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

export interface NoteListReport {
  readonly notes: readonly NoteStat[];
  readonly skippedDirectories: number;
}

export interface CreateFileRequest {
  /** Vault-relative folder. Must be inside the configured writable folders. */
  readonly folder: string;
  /** Untrusted: the file name is built from it (sanitized), never used as given. */
  readonly title: string;
  /** The whole file text, frontmatter included. */
  readonly content: string;
}

export interface CreatedFile {
  /** Vault-relative, `/` separated, NFC. */
  readonly path: string;
  /** True when the name was taken and a numeric suffix was added. */
  readonly suffixAdded: boolean;
  readonly sizeBytes: number;
}

/**
 * Access to the Obsidian vault. Every method takes vault-relative paths and throws
 * `VaultError`. Implementations must route every path through `resolveVaultPath`.
 */
export interface VaultFs {
  /** Markdown notes the policy allows, sorted by path. Never reads note bodies. */
  listNotes(): Promise<readonly NoteStat[]>;
  /**
   * Like `listNotes`, plus how many directories could not be read and were skipped. A caller that
   * deletes things for notes it did not see must not do so when this is above zero.
   */
  listNotesReport(): Promise<NoteListReport>;
  statNote(path: string): Promise<NoteStat>;
  readNote(path: string): Promise<NoteContent>;
  /**
   * Creates a NEW note in a writable folder and returns where. Never overwrites, never edits or
   * deletes: a taken name gets a numeric suffix. Throws `not_writable` outside the writable
   * folders (and always when none are configured).
   */
  createFile(request: CreateFileRequest): Promise<CreatedFile>;
}
