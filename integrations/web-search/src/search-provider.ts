/** One web hit, already reduced to plain text. Everything in it is untrusted external content. */
export interface WebSearchResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  /** Host of `url` without a leading `www.`. */
  readonly domain: string;
}

export interface WebSearchRequest {
  readonly query: string;
  /** Maximum results wanted. The provider may return fewer, never more. */
  readonly limit: number;
  readonly signal?: AbortSignal;
}

/** The only thing the tool knows about a search engine, so a provider can be replaced (ADR-0066). */
export interface SearchProvider {
  search(request: WebSearchRequest): Promise<readonly WebSearchResult[]>;
}

export type WebSearchErrorCode =
  "auth_failed" | "rate_limited" | "unavailable" | "timeout" | "bad_response";

/** Typed failure with a fixed message: never the key, the query, a URL or a response body. */
export class WebSearchError extends Error {
  readonly code: WebSearchErrorCode;

  constructor(code: WebSearchErrorCode, message: string) {
    super(message);
    this.name = "WebSearchError";
    this.code = code;
  }
}
