export type VaultErrorCode =
  | "invalid_path"
  | "path_escapes_vault"
  | "not_readable"
  | "not_writable"
  | "not_a_note"
  | "not_found"
  | "too_large"
  | "too_many_notes"
  | "too_deep"
  | "name_unavailable"
  | "invalid_content"
  | "vault_unavailable"
  | "io_error";

// Fixed text only: a path, a note name or an OS error message never ends up in an error, because
// they can reveal the user's folder names and vault location.
const FIXED_MESSAGES: Record<VaultErrorCode, string> = {
  invalid_path: "The path is not a valid vault path.",
  path_escapes_vault: "The path leads outside the vault.",
  not_readable: "The path is not in a readable part of the vault.",
  not_writable: "The path is not in a writable part of the vault.",
  not_a_note: "The path is not a Markdown note.",
  not_found: "The note does not exist.",
  too_large: "The note is larger than the allowed size.",
  too_many_notes: "The vault has more notes than the listing limit.",
  too_deep: "The vault has folders nested deeper than the listing limit.",
  invalid_content: "The note content is not valid.",
  name_unavailable: "No free file name was found for the new note.",
  vault_unavailable: "The configured vault path does not exist or is not a directory.",
  io_error: "The vault could not be read.",
};

export class VaultError extends Error {
  readonly code: VaultErrorCode;

  constructor(code: VaultErrorCode) {
    super(FIXED_MESSAGES[code]);
    // Not enumerable, so an error has no own properties beyond its documented fields.
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}
