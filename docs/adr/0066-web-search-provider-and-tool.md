# ADR-0066: Web search provider interface and the Brave adapter

- Status: Accepted
- Date: 2026-12-10

## Context

P4-10 gives the model web search. The user chose the Brave Search API (not Google, never scraped). The Brave documentation and terms could not be read while building (no network use was allowed), so endpoint, parameters and response fields below come from prior knowledge and are verified only against mocked responses. Quota, plan limits and whether results may be stored are unverified (live check pending).

## Decision

- `integrations/web-search` holds a `SearchProvider` interface (`search({query, limit, signal}) -> {title, url, snippet, domain}[]`), a typed `WebSearchError` (`auth_failed`, `rate_limited`, `unavailable`, `timeout`, `bad_response`) and `createBraveSearchProvider`. The tool depends on the interface only, so another provider can replace Brave without touching it.
- Brave: `GET https://api.search.brave.com/res/v1/web/search` with `q`, `count` (max 20), `safesearch=moderate`, `text_decorations=false`; header `X-Subscription-Token`. The key is in that one header, never in a URL, error, log or prompt. The response is parsed with Zod (`web.results[]` with `title`, `url`, `description`).
- Results are reduced to plain text at the adapter: tags removed, entities decoded once, control and format characters dropped, whitespace collapsed, title capped at 200 and snippet at 500 characters, URL at 500. Only `http` and `https` URLs without credentials are kept. The response body is read with a 1 MB cap, redirects are refused, a timeout (8 s) and the caller's abort signal apply. HTTP 401 and 403 map to `auth_failed`, 429 to `rate_limited`, 5xx to `unavailable`, other statuses to `bad_response`. Network errors collapse to a fixed message, because the original can carry the request URL.
- Nothing ever requests a result URL. `web.fetch` stays out of scope (SSRF, size).

### Tool `web.search`

`apps/server/src/tools/web-search.ts`: input `query` (1 to 300) and optional `limit` (1 to 10, default 5), strict schema. Risk `low`, permission `browser.read` (already in the vocabulary). The result is `{status:"ok", trust:"external web content", count, results[]}`; the pipeline frame (ADR-0022) wraps it as untrusted data. Provider failures return `{status:"error", code, message}` with fixed text (so the model can act on it), unexpected errors throw. A per-process limit of 20 calls per minute protects the user's quota from a looping model. Logs carry a truncated SHA-256 of the query, never the query.

### Registration

`BRAVE_SEARCH_API_KEY` is read in config (blank means unset, a malformed value is rejected without echoing it, no default). `apps/server/src/wire-web-search.ts` registers the tool and returns the `browser.read` grant only when the key exists; without it the tool does not exist, `start-server.ts` has one call, and nothing crashes. The key is also added to the request redactor literals.

## Alternatives

- A per-tool permission `web.search`: rejected, `browser.read` exists in the vocabulary.
- Escaping markup in snippets instead of stripping: rejected, the model gains nothing from tags and the frame already escapes.
- Following links for richer snippets: rejected, a separate risk.

## Consequences

- Low risk and read-only, so the default policy allows it without approval; the model can send the user's query words to a third party. This is inherent to web search; the system prompt and the user's choice to set the key are the control.
- Snippets are still free text from the web: the frame and label mitigate, they are not a boundary. Policy never depends on what the model reads.
- Not verified: real Brave API, quota and storage terms, response shape drift, the real gateway with this tool (live check pending).
