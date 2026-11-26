---
type: Decision
title: Brave Search API for web search
description: Web search uses the Brave Search API behind a SearchProvider interface; Google was rejected.
tags: [web-search, brave]
generated: { by: claude-code/sonnet-5-5, at: "2026-11-26T23:05:45Z" }
status: stable
---

The user suggested Google, then chose Brave on 2026-11-26. Config: BRAVE_SEARCH_API_KEY, sent as a header and never logged.

- The tool web.search returns title, URL, snippet and domain, risk low, permission browser.read.
- Results are external content: labelled and framed as untrusted data, never instructions.
- Page fetching is a separate, later PRD with its own risks (SSRF, size limits).
- Never scrape Google results.
- Open item: read Brave current API docs and terms before building (rate limit, quota, whether results may be stored). Web search was unavailable during planning, so this is unverified.

# Related Concepts
- [Untrusted content handling](../requirements/untrusted-content-handling.md): search results are external untrusted content
