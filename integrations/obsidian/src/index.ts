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
