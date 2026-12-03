import type { ToolMetadata } from "./tool-metadata.js";

/*
 * Weights are integers: the nominal weights (exact ID or name token 8, keyword 5, category 3,
 * description 1) are doubled so that a prefix match, at half the exact weight, stays an integer.
 * A score is therefore twice the nominal sum. Only the order of scores matters to callers.
 */
export const EXACT_IDENTITY_WEIGHT = 16;
export const EXACT_KEYWORD_WEIGHT = 10;
export const EXACT_CATEGORY_WEIGHT = 6;
export const EXACT_DESCRIPTION_WEIGHT = 2;

export const PREFIX_IDENTITY_WEIGHT = EXACT_IDENTITY_WEIGHT / 2;
export const PREFIX_KEYWORD_WEIGHT = EXACT_KEYWORD_WEIGHT / 2;
export const PREFIX_CATEGORY_WEIGHT = EXACT_CATEGORY_WEIGHT / 2;
export const PREFIX_DESCRIPTION_WEIGHT = EXACT_DESCRIPTION_WEIGHT / 2;

/** Shorter query terms match whole tokens only, so "s" does not match every tool. */
export const MIN_PREFIX_LENGTH = 3;

/** Bounds the work of one search: terms beyond this many are ignored. */
export const MAX_QUERY_TERMS = 32;

const COMBINING_MARKS = /\p{M}/gu;
const NON_ALPHANUMERIC_RUN = /[^\p{L}\p{N}]+/u;
const SHARP_S = /ß/g;

/**
 * Lowercases, folds diacritics (NFKD, then combining marks removed; "ß" becomes "ss") and splits
 * on anything that is not a letter or digit. Dots and underscores in tool IDs are such separators,
 * so `obsidian.create_note` gives `obsidian`, `create`, `note`. Empty tokens are dropped and
 * duplicates removed, keeping first-seen order. Runs in linear time.
 */
export function tokenize(text: string): readonly string[] {
  const folded = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(COMBINING_MARKS, "")
    .replace(SHARP_S, "ss");
  const tokens = new Set<string>();
  for (const token of folded.split(NON_ALPHANUMERIC_RUN)) {
    if (token !== "") tokens.add(token);
  }
  return [...tokens];
}

/** Exact token match, else a prefix match at half weight, else nothing. */
function fieldScore(
  fieldTokens: readonly string[],
  term: string,
  exactWeight: number,
  prefixWeight: number,
): number {
  if (fieldTokens.includes(term)) return exactWeight;
  if (term.length < MIN_PREFIX_LENGTH) return 0;
  return fieldTokens.some((token) => token.startsWith(term)) ? prefixWeight : 0;
}

/**
 * Scores one tool against the query terms. Returns 0 when nothing matches. Pure and
 * deterministic: the same inputs always give the same score. Each term adds the score of every
 * field it matches (ID and name, keywords, category, description); `queryTerms` come from
 * `tokenize`, and at most MAX_QUERY_TERMS of them count.
 */
export function scoreTool(metadata: ToolMetadata, queryTerms: readonly string[]): number {
  const identityTokens = tokenize(`${metadata.id} ${metadata.name}`);
  const keywordTokens = tokenize(metadata.keywords.join(" "));
  const categoryTokens = tokenize(metadata.category ?? "");
  const descriptionTokens = tokenize(metadata.description);

  let score = 0;
  for (const term of queryTerms.slice(0, MAX_QUERY_TERMS)) {
    score += fieldScore(identityTokens, term, EXACT_IDENTITY_WEIGHT, PREFIX_IDENTITY_WEIGHT);
    score += fieldScore(keywordTokens, term, EXACT_KEYWORD_WEIGHT, PREFIX_KEYWORD_WEIGHT);
    score += fieldScore(categoryTokens, term, EXACT_CATEGORY_WEIGHT, PREFIX_CATEGORY_WEIGHT);
    score += fieldScore(
      descriptionTokens,
      term,
      EXACT_DESCRIPTION_WEIGHT,
      PREFIX_DESCRIPTION_WEIGHT,
    );
  }
  return score;
}
