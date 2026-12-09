---
type: Decision
title: Memory and knowledge browser UI (P4-09)
description: "Web area at /memory with search over notes and memories, a no-optimistic-update review queue, an index status panel with single-flight reindex and a confirmed force option, and Used source chips linked by the run's assistant message id; every vault or memory string shown as capped plain text."
tags: [memory, ui, security, web, p4-09]
generated: { by: agent/mcp, at: "2026-12-09T18:00:00Z" }
status: stable
---

Recorded in docs/adr/0036-memory-browser-ui.md (ADR-0036). Verified in jsdom with a fake client only. Not opened in a real browser, with a real vault or with the real gateway (pending user items in the README Phase 4 checklist and docs/live-checks.md).

## Decision
- A route `/memory` in the in-house router and a Knowledge link in the header. The web app only uses `shared` and `api-client`: new `getRun` and a `force` option on reindex.
- All note and memory text (paths, titles, headings, snippets, memory content, source refs) is a React text child after `displayText` (control, bidi and zero-width characters neutralized, hard length caps, CSS wrapping). No Markdown, no HTML, no links built from this data.
- Search: debounced, aborts older requests, drops stale responses. Notes come from the server, confirmed memories are filtered in the client from one page of the list because there is no memory search endpoint. `memory_disabled` is shown as "no vault configured".
- Review queue: no optimistic updates, one request per item, 404 removes the item and 409 re-reads it, delete is permanent and says so, edit mirrors the server text rule and shows server errors in words.
- Status panel: fixed sentences per error code, single-flight reindex, `already_running` as information with bounded polling, force reindex behind a warning about an empty vault.
- Source chips: `RunDto.assistantMessageId` links a run's `sources` to the assistant message, read only after the run ends in the open page. A reloaded conversation shows none because a saved message has no run id (needs a server change). The per-conversation retrieval toggle control is not built yet.
- Dev only: `pnpm --filter @anton/server dev:seed-memories` seeds fake pending memories because `memory.remember` cannot run before P5-01.

# Related Concepts
- [Retrieval into the agent context (P4-08)](retrieval-into-context.md)
- [Memory records, provenance and the review queue (P4-07)](memory-records-and-provenance.md)
- [Tool activity in the UI](tool-activity-ui.md)
- [Chat UI and Markdown rendering](chat-ui-and-markdown-rendering.md)
