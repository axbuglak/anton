const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

// Control and format characters (bidi overrides, zero-width) are never wanted in a snippet.
const UNWANTED_CHARACTERS = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu;

function decodeEntity(match: string, body: string): string {
  if (body.startsWith("#")) {
    const code =
      body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : Number(body.slice(1));
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  }
  return ENTITIES[body.toLowerCase()] ?? match;
}

/**
 * Turns an HTML-ish fragment from a search API into plain text: tags are removed (not escaped,
 * so the model never sees markup), entities decoded once, control characters dropped, whitespace
 * collapsed and the length capped by whole code points.
 */
export function toPlainText(raw: string, maxChars: number): string {
  const withoutTags = raw.replace(/<[^>]*>/g, " ").replace(/<[^>]*$/, " ");
  const decoded = withoutTags.replace(/&(#?[a-zA-Z0-9]{1,8});/g, decodeEntity);
  const clean = decoded.replace(UNWANTED_CHARACTERS, " ").replace(/\s+/g, " ").trim();
  const points = Array.from(clean);
  return points.length <= maxChars ? clean : `${points.slice(0, maxChars).join("")}...`;
}

/** An http(s) URL without credentials, in canonical form, or undefined. Never fetched here. */
export function safeHttpUrl(raw: string, maxChars: number): URL | undefined {
  if (raw.length > maxChars) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  return url;
}

export function domainOf(url: URL): string {
  return url.hostname.replace(/^www\./, "");
}
