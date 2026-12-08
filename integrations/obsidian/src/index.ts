export {
  createLocalVaultFs,
  DEFAULT_MAX_NOTE_BYTES,
  MAX_DIRECTORY_DEPTH,
  MAX_LISTED_NOTES,
} from "./local-vault-fs.js";
export type { LocalVaultOptions } from "./local-vault-fs.js";
export { resolveVaultPath } from "./resolve-vault-path.js";
export type { ResolvedVaultPath } from "./resolve-vault-path.js";
export { VaultError } from "./vault-errors.js";
export type { VaultErrorCode } from "./vault-errors.js";
export type { NoteContent, NoteStat, VaultFs } from "./vault-fs.js";
export {
  ALWAYS_EXCLUDED_FOLDERS,
  NOTE_EXTENSION,
  WRITABLE_FOLDER,
  createVaultPolicy,
  parseExcludedFolder,
  parseRelativePath,
} from "./vault-policy.js";
export type { VaultPolicy } from "./vault-policy.js";
export {
  DEFAULT_CHUNK_OPTIONS,
  MAX_ANALYZED_CHARS,
  MAX_BODY_LINE_CHARS,
  MAX_CHUNKS,
  MAX_HEADINGS,
  MAX_HEADING_TEXT_CHARS,
  MAX_LINKS,
  MAX_TAGS,
  MAX_FRONTMATTER_CHARS,
  chunkId,
  chunkNote,
  parseNote,
} from "./parse/index.js";
export type {
  ChunkOptions,
  ChunkResult,
  Frontmatter,
  FrontmatterValue,
  NoteChunk,
  NoteHeading,
  NoteLink,
  OffsetRange,
  ParseWarning,
  ParseWarningCode,
  ParsedNote,
} from "./parse/index.js";
export { createFsChangeSource } from "./fs-change-source.js";
export type {
  FsChangeSourceOptions,
  FsVaultChangeSource,
  VaultChangeEvents,
  VaultWatchErrorCode,
} from "./fs-change-source.js";
