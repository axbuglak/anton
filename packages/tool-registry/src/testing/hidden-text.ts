// Hand-written code points, deliberately NOT derived from the production regex, so a test over
// this list can fail when the production rule is wrong.

/** Characters that render as nothing or reorder text. Tab and newline are not in this list. */
export const HIDDEN_CODE_POINTS: readonly (readonly [label: string, codePoint: number])[] = [
  ["NUL", 0x0000],
  ["BEL", 0x0007],
  ["carriage return", 0x000d],
  ["ESC", 0x001b],
  ["DEL", 0x007f],
  ["C1 NEL", 0x0085],
  ["C1 APC", 0x009f],
  ["soft hyphen", 0x00ad],
  ["combining grapheme joiner", 0x034f],
  ["arabic letter mark", 0x061c],
  ["hangul choseong filler", 0x115f],
  ["hangul jungseong filler", 0x1160],
  ["khmer inherent vowel", 0x17b4],
  ["mongolian vowel separator", 0x180e],
  ["zero width space", 0x200b],
  ["zero width non-joiner", 0x200c],
  ["zero width joiner", 0x200d],
  ["left-to-right mark", 0x200e],
  ["right-to-left mark", 0x200f],
  ["line separator", 0x2028],
  ["paragraph separator", 0x2029],
  ["bidi embedding", 0x202a],
  ["bidi override", 0x202e],
  ["word joiner", 0x2060],
  ["invisible plus", 0x2064],
  ["bidi isolate", 0x2066],
  ["bidi pop isolate", 0x2069],
  ["inhibit symmetric swapping", 0x206a],
  ["braille blank", 0x2800],
  ["hangul filler", 0x3164],
  ["variation selector 1", 0xfe00],
  ["variation selector 16", 0xfe0f],
  ["byte order mark", 0xfeff],
  ["halfwidth hangul filler", 0xffa0],
  ["interlinear annotation", 0xfff9],
  ["language tag", 0xe0001],
  ["tag letter I", 0xe0049],
  ["tag cancel", 0xe007f],
  ["variation selector 17", 0xe0100],
  ["private use (BMP)", 0xf8ff],
  ["private use (plane 15)", 0xf0000],
  ["lone high surrogate", 0xd800],
  ["lone low surrogate", 0xdc00],
];

/** Ordinary text that must keep working. */
export const LEGITIMATE_TEXTS: readonly string[] = [
  "Search the notes in the vault.",
  "Prüfung der Größe, Straße und Bücher: ÄÖÜ äöü ß",
  "Пошук нотаток у сховищі",
  "Українська: ґ є і ї",
  "tab\tseparated",
  "two\nlines",
  "a single emoji 🔍 is a plain symbol",
  "non-breaking\u{a0}space",
];

/** Emoji sequences need U+200D or U+FE0F. Rejected on purpose: descriptions are model instructions. */
export const EMOJI_SEQUENCES: readonly string[] = ["👨\u{200d}👩\u{200d}👧", "❤\u{fe0f}"];

export function textWith(codePoint: number): string {
  return `a${String.fromCodePoint(codePoint)}b`;
}
