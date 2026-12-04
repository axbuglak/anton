import { tokenize } from "@anton/tool-registry";
import { MAX_QUERY_TERMS } from "./types.js";

/** Common filler words (English and German, already folded by `tokenize`) that match nothing useful. */
const STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "of",
  "to",
  "in",
  "on",
  "for",
  "with",
  "my",
  "me",
  "i",
  "is",
  "are",
  "it",
  "this",
  "that",
  "at",
  "by",
  "from",
  "please",
  "can",
  "you",
  "your",
  "der",
  "die",
  "das",
  "und",
  "oder",
  "ein",
  "eine",
  "im",
  "mit",
  "von",
  "zu",
  "fur",
  "auf",
  "ist",
  "sind",
  "mein",
  "meine",
  "meinen",
  "meinem",
  "meiner",
  "bitte",
]);

/** Shorter words are left alone: trimming them would produce noise. */
const MIN_VARIANT_WORD_LENGTH = 6;
/** A suffix is trimmed only when at least this much of the word remains. */
const MIN_STEM_LENGTH = 4;
/** Longest first, so "notizen" gives "notiz" before "notize". */
const GERMAN_SUFFIXES = ["en", "er", "n", "e", "s"] as const;
/** `tokenize` already folds umlauts to a, o and u, so the ASCII spellings are mapped the same way. */
const TRANSLITERATIONS: readonly (readonly [RegExp, string])[] = [
  [/ae/g, "a"],
  [/oe/g, "o"],
  [/ue/g, "u"],
];

function variantsOf(term: string): readonly string[] {
  if (term.length < MIN_VARIANT_WORD_LENGTH) return [];
  const transliterated = TRANSLITERATIONS.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement),
    term,
  );
  const bases = transliterated === term ? [term] : [term, transliterated];
  const variants = transliterated === term ? [] : [transliterated];
  for (const base of bases) {
    for (const suffix of GERMAN_SUFFIXES) {
      const stem = base.endsWith(suffix) ? base.slice(0, base.length - suffix.length) : "";
      if (stem.length >= MIN_STEM_LENGTH) variants.push(stem);
    }
  }
  return variants;
}

/**
 * Search terms of a user text: tokenized like tool metadata, stopwords dropped, plus a few
 * transliteration and German-suffix variants so "Notizen" finds a tool keyworded "notiz".
 * No stemming library.
 *
 * Each word is followed by its own variants (first-seen order, deduplicated). Over
 * `MAX_QUERY_TERMS` the list keeps its first half and its last half, so both the opening and the
 * closing words of a long message keep their variants. The middle is dropped. Deterministic.
 */
export function expandQueryTerms(userText: string): readonly string[] {
  const words = tokenize(userText).filter((word) => !STOPWORDS.has(word));
  const interleaved = new Set<string>();
  for (const word of words) {
    interleaved.add(word);
    for (const variant of variantsOf(word)) interleaved.add(variant);
  }
  const terms = [...interleaved];
  if (terms.length <= MAX_QUERY_TERMS) return terms;
  const head = Math.ceil(MAX_QUERY_TERMS / 2);
  const tail = MAX_QUERY_TERMS - head;
  return [...terms.slice(0, head), ...terms.slice(terms.length - tail)];
}
