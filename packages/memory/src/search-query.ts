/** A query is cut to this many characters before it is looked at. */
export const MAX_QUERY_CHARS = 500;
/** More terms than this cannot be typed into a search box on purpose. */
export const MAX_QUERY_TERMS = 12;
export const MAX_TERM_CHARS = 64;

// A run of letters, digits and combining marks in any script: the same classes the unicode61
// tokenizer keeps (so `title:x`, `a*`, `"x"`, `(a)`, `-a` and `^a` all fall apart into plain words).
const TERM_PATTERN = /[\p{L}\p{N}\p{M}]+/gu;

/**
 * Turns user text into plain search words. The result contains letters and digits only, so it
 * cannot hold a quote, a star, a colon, a bracket or a NUL. This is the first of two defences:
 * the store quotes every term again (ADR-0030). Never interpolate raw user text into MATCH.
 */
export function toSearchTerms(query: string): string[] {
  return extractTerms(query, () => true);
}

/** The shared walk: distinct words in order, at most `MAX_QUERY_TERMS`, those `accepts` says yes to. */
export function extractTerms(
  query: string,
  accepts: (key: string) => boolean,
  cap: number = MAX_QUERY_TERMS,
): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  const limited = query.slice(0, MAX_QUERY_CHARS).normalize("NFC");
  for (const match of limited.matchAll(TERM_PATTERN)) {
    const term = match[0].slice(0, MAX_TERM_CHARS);
    const key = term.toLowerCase();
    if (seen.has(key) || !accepts(key)) {
      continue;
    }
    seen.add(key);
    terms.push(term);
    if (terms.length >= cap) {
      break;
    }
  }
  return terms;
}
