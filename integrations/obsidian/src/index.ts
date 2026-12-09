export {
  createLocalVaultFs,
  DEFAULT_MAX_CREATE_BYTES,
  DEFAULT_MAX_NOTE_BYTES,
  MAX_DIRECTORY_DEPTH,
  MAX_LISTED_NOTES,
} from "./local-vault-fs.js";
export type { LocalVaultOptions } from "./local-vault-fs.js";
export { resolveVaultPath } from "./resolve-vault-path.js";
export type { ResolvedVaultPath } from "./resolve-vault-path.js";
export { VaultError } from "./vault-errors.js";
export type { VaultErrorCode } from "./vault-errors.js";
export type { CreateFileRequest, CreatedFile, NoteContent, NoteStat, VaultFs } from "./vault-fs.js";
export { MAX_COLLISION_ATTEMPTS, MAX_CREATED_PATH_CHARS } from "./create-file.js";
export type { WriteOps } from "./create-file.js";
export { FALLBACK_NOTE_STEM, MAX_NOTE_STEM_BYTES, sanitizeNoteStem } from "./note-name.js";
export {
  MAX_BODY_CHARS,
  MAX_NOTE_TAGS,
  MAX_TAG_CHARS,
  MAX_TITLE_CHARS,
  buildNoteContent,
  isValidTag,
  neutralizePluginTriggers,
} from "./note-template.js";
export type { NewNoteContent } from "./note-template.js";
export {
  ALWAYS_EXCLUDED_FOLDERS,
  NOTE_EXTENSION,
  WRITABLE_FOLDER,
  createVaultPolicy,
  parseExcludedFolder,
  parseRelativePath,
  parseWritableFolder,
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
