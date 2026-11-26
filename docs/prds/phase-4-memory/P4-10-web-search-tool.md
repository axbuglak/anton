# P4-10 — Web search tool (untrusted output)

**Phase:** 4 · **Depends on:** P3-07 · **Size:** M · **Needs from user:** a Brave Search API key (`BRAVE_SEARCH_API_KEY`)

## Goal
Give Anton web search behind an adapter, with every result marked as untrusted external content.

## Scope
- `integrations/web-search`: `SearchProvider` interface and one adapter chosen with the user (list options and trade-offs first: cost, privacy, API terms).
- Tool `web.search` (query, limit): returns title, URL, snippet, source domain. Risk `low`, permission `browser.read`.
- Output framed with the trust label `external web content`.
- Rate limit and timeout. Query logging stores no more than the query hash by default.
- Optional `web.fetch` is out of scope here, and a later PRD must treat page fetching as a separate risk (SSRF, size).

## Provider choice
Decided by the user: **Brave Search API** (not Google). Config: `BRAVE_SEARCH_API_KEY`, sent as a header and never logged.

Before building, read Brave's current API documentation and terms, since I could not check them: the endpoint and parameters, the rate limit and monthly quota of the user's plan, the response fields (title, URL, description), and whether results may be stored or only displayed. Record anything that affects the design in a short ADR.

The `SearchProvider` interface stays, so a different provider can replace Brave later without touching the tool. Google results must never be scraped.

## Out of scope
Fetching and reading full pages. Browser automation.

## Design
- Adapter pattern. The key comes from env, with `.env.example` placeholders only.
- The tool returns data only. It never returns instructions or follows links.

## Tasks
- [ ] Choose the provider with the user and record an ADR.
- [ ] Implement the adapter with mocked-response tests and the tool contract tests.
- [ ] Security test: a result snippet containing instructions stays inside the data frame and cannot trigger tools.

## Acceptance criteria
- Results include source URLs and snippets.
- External content is labelled and framed.
- Missing key disables the tool with a clear status, and nothing crashes.

## Verification
Ask a current-events question; check that the answer cites URLs.

Spec refs: §8.7, §9.6, §8.4.
