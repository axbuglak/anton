// The single list of file names that are editor, OS or sync-tool leftovers. The watcher skips them
// and the note-name sanitizer removes them from created names, so a created note is never indexed
// once and then dropped by a later scan (ADR-0033). Case-insensitive.
export const IGNORED_NAME_SOURCES: readonly string[] = [
  String.raw`\.sync-conflict-`,
  String.raw`\(conflicted copy`,
  String.raw`\.icloud$`,
  String.raw`\.tmp$`,
  "~$",
  String.raw`^\.#`,
  String.raw`^~\$`,
  String.raw`\.sw[pxo]$`,
  String.raw`^\.sb-`,
  String.raw`^\.~lock\.`,
  String.raw`^\.goutputstream`,
  String.raw`\.tmp-`,
  String.raw`^\.tmp-`,
];

export const IGNORED_NAME = new RegExp(IGNORED_NAME_SOURCES.join("|"), "i");
