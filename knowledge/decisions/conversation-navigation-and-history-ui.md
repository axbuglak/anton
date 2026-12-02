---
type: Decision
title: Conversation navigation and history UI (P2-08)
description: "In-house History API router (/ and /c/:id, typed navigation, ids validated, pathname never decoded), a conversation list on plain hooks and a reducer, sidebar rename and archive with Undo, FIFO toasts, RoutedChat replacing ChatController, and a server auto-title from the first message; done except the manual browser check."
tags: [web, routing, conversation-list, toast, auto-title, p2-08, security, a11y, phase-2-gate]
generated: { by: agent/mcp, at: "2026-12-02T23:23:30Z" }
status: stable
---

Full record: docs/adr/0019-conversation-navigation-and-history-ui.md. Reference: docs/10_INTERFACES_AND_API.md (10.3.1 title rule, 10.5), docs/04_TECH_STACK.md. Code: apps/web/src/routing, apps/web/src/conversations, apps/web/src/toast, apps/server/src/application/derive-conversation-title.ts. Status: done except the manual real-browser check and the real-gateway run (user tasks). Phase 2 gate: automated checks green, manual browser walkthrough and live gateway run pending (user).

## Routing
- In-house History API router, no dependency. AppRoute is home, conversation(id) or not_found. parseRoute never decodes the pathname and validates ids with the shared conversationIdSchema, so a malformed id makes zero requests. Navigation is typed only (no string URLs: no open redirect, no javascript:). createRouteStore uses useSyncExternalStore; navigationId bumps on push and on popstate to a different route, not on replace or a same-route popstate (skip-link fragment). The base path is validated and Link handles only plain left clicks.
- Rejected: react-router 8.5.3 (8 days old, extra transitive packages), wouter, TanStack Query 5.108.4 (too new). Revisit when more than a few routes exist.
- Production (P10-01 requirement, added to that PRD): serve index.html for GET paths that are not /api/* and not files, keep a JSON 404 for unknown /api/*, and a CSP compatible with the History API. Dev deep links work through the Vite SPA fallback.

## List, sidebar, toasts
- useConversationList with list-state.ts (plain hooks and a reducer): page size 30 with Load more, mergeFirstPage (keeps the old tail while a nextCursor exists), insertSorted, tombstones so Undo restores a removed row, optimistic rename, pessimistic archive, per-id pending guard, refresh coalescing with a generation counter, stale responses dropped, fixed client-side ActionResult texts. Refresh on create, send accepted, run terminal, archive or restore; no polling.
- Sidebar: rename (F2 or button, Enter commits, Escape cancels, IME-safe), archive with Undo, New conversation, aria-current. Titles are text inside bdi; a title with no visible characters shows Untitled conversation.
- Toasts: FIFO, one visible, 6 s with pause on hover and focus, Escape only with focus inside, a polite live region without a role (the connection indicator keeps the only role=status), show() returns the id or null, non-action toasts capped at 5, Undo toasts never dropped silently (ceiling 20), focus to the matching Undo after a keyboard archive and restored on close.

## Seam
- ChatController removed. RoutedChat derives conversationId from the route; the first send creates a conversation and replaces the URL with /c/:id, keeping the live stream and the draft (adoption). Switching aborts the old stream and never cancels the run. A conversation with activeRunId reattaches and replays from seq 0. Unknown or malformed ids show a not-found notice with a link home. HistoryState gained not_found. Archiving the open conversation navigates home (replace); the draft stays (accepted).

## Server auto-title (amends the conversation HTTP API decision)
- First message of a conversation still titled New conversation becomes the title: single spaces, control, bidi, zero-width and invisible characters stripped, at most 60 code points plus an ellipsis, unchanged when nothing visible remains. Never overwrites an explicit title; a rename failure is logged by code only and never fails the send. Edge: a person who explicitly set New conversation is auto-titled.
- By design DTOs, list responses and the sidebar carry the start of the first message. A secret pasted at the start of a first message would appear in the title: accepted, no redaction logic, a known limitation.

## Deferred and known gaps
- Tail parameter for messages still deferred (history walked from the oldest page, 50 pages x 200, 500 rendered, newest may be missing past 10,000 messages); owner: a hardening PRD with retention.
- Archived conversations cannot be listed or restored after the Undo toast is gone; no cross-tab sync; empty New conversation rows if a create succeeds but the send fails; no virtualization; the draft carries into home after archiving the open conversation; toast clearance CSS variable not verified in a browser; Vite preview port 4173 not in the Origin allowlist.

## Tests and review
- jsdom only for the web (not a real browser): routing, list state, rename, toasts, App.integration tests against an in-memory fake backend. Server: derive tests with fuzz, first and second message rules, a privacy test, contract tests, and history-survives-restart.integration.test.ts (the real server started twice on one temp database). A flaky server test (same-millisecond ULID order) was found by review and fixed with an injected clock.
- Security review: no exploitable vulnerability. Fixed: invisible and bidi characters in derived titles, wrong-toast focus, a silently dropped Undo, stale isActive after archive, a popstate draft wipe, base path validation.
- Manual walkthrough (user): README Phase 2 checklist, with ANTON_DATABASE_PATH set to an absolute temp path for both pnpm dev:fake runs.

# Related Concepts
- [Chat UI, run state and Markdown rendering (P2-07)](chat-ui-and-markdown-rendering.md): Replaces the ChatController seam with routing and keeps the useRun options and adoption.
- [Web client scaffold and typed API client (P2-06)](web-client-and-api-client.md): Builds the list, rename and archive on the typed API client and keeps the no-secrets, fixed-error-text rules.
- [Conversation HTTP API, access policy and dev fake model (P2-05)](conversation-http-api.md): Amends it with the server auto-title and consumes PATCH archive, the list and activeRunId.
- [PRD roadmap and open items](../plan/prd-roadmap.md): P2-08 is done except the browser check; the Phase 2 gate manual walkthrough is pending.
