import { extractTerms } from "./search-query.js";

// Words that say nothing about a topic. A question is mostly such words, and an OR query over them
// would match every note. The lists are short on purpose (English, German, Russian, Ukrainian):
// ranking (bm25) already weighs rare words higher, this only keeps the query and the relevance
// check from being decided by glue words.
const STOP_WORDS: ReadonlySet<string> = new Set(
  [
    // Words of the retrieval frame: a user who pastes a block would otherwise search for them
    "anton retrieved untrusted",
    // English
    "the and but for with from about into out over under again also any all some each more most",
    "other such only own same too very just tell please what which who whom whose when where why",
    "how not yes than then there here this that these those was were been being are did does done",
    "have has had will would can could should may might must you your she her him his its they",
    "them their our ours mine is am be do of to in on at by as if it we us me my he i or so no a an",
    // German
    "der die das den dem des ein eine einen einem einer eines und oder aber wenn von zu im am an",
    "auf aus bei mit nach vor für über unter ist sind war waren bin bist sein hat habe haben hatte",
    "wird werden kann können ich mich mir mein meine du dich dir er sie es wir uns ihr euch was",
    "wer wie wo wann warum welche welcher welches nicht kein keine nur auch noch schon sehr dass ob als",
    // Russian
    "и в во не что он на я с со как а то все она так его но да ты к у же вы за бы по только ее мне",
    "было вот от меня еще нет о из ему теперь когда даже ну ли если уже или ни быть был него до вас",
    "там потом себя ничего ей может они тут где есть надо ней для мы тебя их чем была сам без чего",
    "раз тоже себе под будет тогда кто этот того потому этого какой какая какие какое какого какую",
    "мой моя моё мои мою ним здесь этом один тем чтобы нее сейчас были куда зачем всех при об",
    // Ukrainian
    "і в у та й з що як це не до він вона вони ми ви ти ж але від по за для про його її їх мій моя моє",
    "мої твій цей ця ці той те ті який яка яке які де коли чому хто чи бути є був була було були",
    "вже ще тільки також дуже так ні або якщо",
  ]
    .join(" ")
    .split(" ")
    .filter((word) => word !== ""),
);

const MIN_TERM_CODE_POINTS = 2;

/** Most terms one retrieval query uses. Fewer than the search box takes: an OR query over common words scans most of the index. */
export const MAX_RETRIEVAL_TERMS = 8;
const EXTRACT_CAP = 64;

/**
 * Plain search words for retrieval: letters and digits only (so no FTS syntax can get through),
 * lowercase-distinct, without stop words and one-letter words. When there are more than
 * `MAX_RETRIEVAL_TERMS`, the longest ones are kept (longer words are rarer, so they narrow the
 * scan and rank better), in their original order. The store quotes every term again.
 */
export function toRetrievalTerms(query: string): string[] {
  const all = extractTerms(
    query,
    (key) => Array.from(key).length >= MIN_TERM_CODE_POINTS && !STOP_WORDS.has(key),
    EXTRACT_CAP,
  );
  if (all.length <= MAX_RETRIEVAL_TERMS) return all;
  const keep = new Set(
    all
      .map((term, index) => ({ index, length: Array.from(term).length }))
      .sort((a, b) => b.length - a.length || a.index - b.index)
      .slice(0, MAX_RETRIEVAL_TERMS)
      .map((entry) => entry.index),
  );
  return all.filter((_term, index) => keep.has(index));
}

// The index (unicode61, remove_diacritics 2) drops marks from LATIN letters only: "café" matches
// "cafe" but Cyrillic "ё" and "й" stay distinct. The relevance check folds exactly like the index,
// never more, so it cannot accept what the index would not have found (ADR-0035).
const LATIN_MARKS = /(\p{Script=Latin})\p{M}+/gu;
const WORD = /[\p{L}\p{N}\p{M}]+/gu;

function fold(text: string): string {
  return text.normalize("NFD").replace(LATIN_MARKS, "$1").normalize("NFC").toLowerCase();
}

export function foldWords(text: string): Set<string> {
  return new Set(fold(text).match(WORD) ?? []);
}

export function foldTerm(term: string): string {
  return fold(term);
}
