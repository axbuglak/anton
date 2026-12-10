import { z } from "zod";
import { domainOf, safeHttpUrl, toPlainText } from "./sanitize.js";
import { WebSearchError } from "./search-provider.js";
import type { SearchProvider, WebSearchRequest, WebSearchResult } from "./search-provider.js";

export const BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
export const BRAVE_MAX_COUNT = 20;
export const MAX_TITLE_CHARS = 200;
export const MAX_SNIPPET_CHARS = 500;
export const MAX_URL_CHARS = 500;
const DEFAULT_TIMEOUT_MS = 8_000;
/** A search response is a few dozen KB: anything above this is not one. */
const MAX_RESPONSE_BYTES = 1_000_000;

const braveItem = z.object({
  title: z.string().optional(),
  url: z.string(),
  description: z.string().optional(),
});
const braveResponse = z.object({ web: z.object({ results: z.array(braveItem) }).optional() });

export interface BraveProviderOptions {
  readonly apiKey: string;
  readonly timeoutMs?: number;
  /** Injected so tests never touch the network. */
  readonly fetch?: typeof fetch;
}

/** Reads at most `maxBytes`, then cancels: a hostile or broken server cannot fill memory. */
async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) return "";
  const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    const value = chunk.value;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new WebSearchError("bad_response", "The search response was too large.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function errorForStatus(status: number): WebSearchError {
  if (status === 401 || status === 403) {
    return new WebSearchError("auth_failed", "The search provider rejected the API key.");
  }
  if (status === 429) {
    return new WebSearchError("rate_limited", "The search provider rate limit was reached.");
  }
  if (status >= 500) {
    return new WebSearchError("unavailable", "The search provider is unavailable.");
  }
  return new WebSearchError("bad_response", "The search provider refused the request.");
}

function toResult(item: z.infer<typeof braveItem>): WebSearchResult | undefined {
  const url = safeHttpUrl(item.url, MAX_URL_CHARS);
  if (url === undefined) return undefined;
  return {
    title: toPlainText(item.title ?? "", MAX_TITLE_CHARS),
    url: url.href,
    snippet: toPlainText(item.description ?? "", MAX_SNIPPET_CHARS),
    domain: domainOf(url),
  };
}

/**
 * Brave Search API adapter (ADR-0066). The key goes into one request header and nowhere else:
 * not into a URL, an error or a log. Redirects are refused and result URLs are never requested.
 */
export function createBraveSearchProvider(options: BraveProviderOptions): SearchProvider {
  const { apiKey } = options;
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async search(request: WebSearchRequest): Promise<readonly WebSearchResult[]> {
      const count = Math.min(Math.max(1, request.limit), BRAVE_MAX_COUNT);
      const url = new URL(BRAVE_ENDPOINT);
      url.searchParams.set("q", request.query);
      url.searchParams.set("count", String(count));
      url.searchParams.set("safesearch", "moderate");
      url.searchParams.set("text_decorations", "false");

      const timeout = AbortSignal.timeout(timeoutMs);
      const signal =
        request.signal === undefined ? timeout : AbortSignal.any([request.signal, timeout]);

      let body: string;
      try {
        const response = await doFetch(url, {
          method: "GET",
          headers: { Accept: "application/json", "X-Subscription-Token": apiKey },
          redirect: "error",
          signal,
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw errorForStatus(response.status);
        }
        body = await readCapped(response, MAX_RESPONSE_BYTES);
      } catch (error) {
        if (error instanceof WebSearchError) throw error;
        if (request.signal?.aborted === true) throw error;
        if (timeout.aborted) {
          throw new WebSearchError("timeout", "The search request timed out.");
        }
        // The original error can carry the request URL: only a fixed message leaves here.
        throw new WebSearchError("unavailable", "The search provider could not be reached.");
      }

      let json: unknown;
      try {
        json = JSON.parse(body);
      } catch {
        throw new WebSearchError("bad_response", "The search response was not valid JSON.");
      }
      const parsed = braveResponse.safeParse(json);
      if (!parsed.success) {
        throw new WebSearchError("bad_response", "The search response had an unexpected shape.");
      }
      const results: WebSearchResult[] = [];
      for (const item of parsed.data.web?.results ?? []) {
        const result = toResult(item);
        if (result !== undefined) results.push(result);
        if (results.length >= count) break;
      }
      return results;
    },
  };
}
