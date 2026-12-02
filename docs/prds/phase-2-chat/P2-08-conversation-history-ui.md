# P2-08 — Conversation history UI and status states

**Phase:** 2 · **Depends on:** P2-07 · **Size:** S

## Goal
Create, switch, rename and archive conversations from the sidebar. This completes the Phase 2 milestone.

## Scope
- Sidebar list (newest first, paginated or infinite scroll), active highlight, "New conversation".
- Rename inline; archive with an undo toast.
- Route per conversation (`/c/:id`) so reload and deep links work.
- Resume: opening a conversation loads its messages; if a run is active, reattach to its event stream.
- Empty, loading and error states for every list.
- Auto-title: the title defaults to the first user message, truncated. Smart titles come later.

## Out of scope
Search across conversations. Delete (only archive).

## Design
- Routing state is the source of truth for the active conversation.
- Reattach uses the same `useRun` hook plus `Last-Event-ID` replay from P2-03.

## Inherits from P2-07
Decisions and details are in [ADR-0018](../../adr/0018-chat-ui-run-state-and-markdown-rendering.md).
- **The seam.** `apps/web/src/chat/ChatController.tsx` holds `activeConversationId`. Replace it with routing: the route param becomes `conversationId`, and `onConversationCreated` becomes a navigation. Keep the hook's adoption of a just-created conversation, so the navigation does not reset the live stream. Keep the `useRun` options (`conversationId`, `onConversationCreated`) unchanged.
- **Tail parameter.** The server has no tail or descending parameter for messages, so `useRun` reads history from the oldest page to the end (50 pages of 200, 500 rendered messages, notice "Some messages are not shown."). Past 10,000 messages the newest may be missing. Add a tail parameter (server and client) and drop the walk, or record why not.
- **List caching decision.** Query library or plain hooks, as P2-06 asked. The chat hook uses plain hooks and a reducer, with no cache.
- **Router decision.** Choose the router with `/c/:id`. Switching conversations must abort the old stream but never cancel the run (already done in `useRun`).
- **History cap wording.** Keep or reword the trimmed-history notice when the list and tail parameter exist.
- Failed and cancelled messages are already shown from `status` (Failed, Stopped). Do not redo them.

## Tasks
- [x] Sidebar, routing, rename, archive and undo: `apps/web/src/conversations/`, `routing/`, `toast/`.
- [x] Reattach to an active run on load (`RoutedChat` with `useRun`, replay from `seq` 0).
- [x] Component tests for list states and reattach (jsdom, plus `App.integration` tests against an in-memory fake backend).
- [x] Update the README with the Phase 2 manual checklist.

## Acceptance criteria (phase 2 gate)
- [x] User can create and reopen conversations; history survives a backend restart. Covered by `history-survives-restart.integration.test.ts` (the real server started twice on one temporary database) and by jsdom tests. Automated, not seen in a real browser.
- [x] Responses stream; errors and active state are visible. Covered with jsdom tests (P2-07 and P2-08). Automated, not seen in a real browser.
- [x] Backend is usable without the browser (P2-05 curl script still passes). Run against a temporary database with `pnpm dev:fake`: exit 0, "All checks passed."
- [x] Typecheck, lint and tests are green; docs updated. Also build, `docs:check` and `okf validate`.

## Verification
- [ ] Full manual walkthrough: new chat, send, reload mid-stream, restart the backend, reopen, archive, undo. **Pending (user)**: not done in a real browser. The checklist is below and in the README.

Phase 2 gate: automated checks green, manual browser walkthrough and live gateway run pending (user).

## Completion notes

Decisions and deviations are recorded in [ADR-0019](../../adr/0019-conversation-navigation-and-history-ui.md). Summary:
- **Routing**: an in-house History API router with no dependency. `AppRoute = home | conversation(id) | not_found`. `parseRoute` never decodes the pathname and validates ids with the shared `conversationIdSchema`. Navigation is typed only (no string URLs, so no open redirect or `javascript:`). `createRouteStore` uses `useSyncExternalStore`, and `navigationId` bumps on push and on `popstate` to a different route, not on replace and not on a same-route `popstate` (skip-link `#fragment`). The base path is validated, and `Link` handles only plain left clicks. Rejected: `react-router` 8.5.3 (8 days old, pulls `cookie-es` and `route-pattern`), `wouter`, TanStack Query 5.108.4 (too new). Revisit when more than a few routes exist.
- **List**: plain hooks and a reducer (`useConversationList`, `list-state.ts`), page size 30, a Load more button. `mergeFirstPage` keeps the old tail beyond the first page's last key whenever the page has a `nextCursor`. `insertSorted`, tombstones so Undo restores a removed last-loaded row, optimistic rename overrides, pessimistic archive, a per-id pending guard, refresh coalescing with a generation counter and dropped stale responses. Fixed client-side `ActionResult` texts, never server text. Refresh on: conversation created, send accepted, run terminal state, archive or restore. No polling.
- **Sidebar**: list, rename (F2 or button, Enter commits, Escape cancels, IME-safe, optimistic), archive with Undo, New conversation, Load more, `aria-current`. Titles are text only inside `<bdi>`, and a title with no visible characters shows "Untitled conversation".
- **Toasts**: FIFO, one visible, 6 s with pause on hover and focus (remaining time kept), Escape only with focus inside, a polite live region without a role (the connection indicator keeps the only `role="status"`), `show()` returns the id or `null`, non-action toasts capped at 5, Undo toasts never dropped silently (ceiling 20), focus goes to the matching Undo after a keyboard archive and is restored on close.
- **The seam**: `ChatController` is removed. `RoutedChat` derives `conversationId` from the route, and the first send replaces the URL with `/c/:id` while the live stream and the draft stay (adoption). Switching aborts the old stream and never cancels the run. A conversation with `activeRunId` reattaches and replays from `seq` 0. An unknown or malformed id shows "This conversation no longer exists" with a link home (malformed ids make zero requests). `HistoryState` gained `not_found`. Archiving the open conversation navigates home (replace), and the draft stays (accepted).
- **Server change (amends ADR-0016)**: auto-title. The first message of a conversation still titled `New conversation` becomes its title: single spaces, control, bidi, zero-width and invisible characters stripped, at most 60 code points plus `…`, unchanged when nothing visible remains. An explicit title is never overwritten, and a rename failure is logged by code only and never fails the send. Edge: a person who explicitly set `New conversation` gets auto-titled. **By design the DTOs, list and sidebar now carry the start of the first message**: a secret pasted at the start of a first message would appear in the title. Accepted, no redaction logic, recorded as a known limitation.
- **Tail parameter deferred**: history is still walked from the oldest page (50 pages of 200, 500 rendered), so the newest messages may be missing past 10,000 messages. Owner: a hardening PRD with retention (server, shared, client and loader changes).
- **Known gaps**: archived conversations cannot be listed or restored after the Undo toast is gone (no archived list in ADR-0016), no cross-tab sync, empty "New conversation" rows when a create succeeds and the send fails, no virtualization, the draft carries into home after archiving the open conversation, the toast clearance CSS variable is not verified in a browser, and Vite `preview` (4173) is not in the Origin allowlist.
- **Tests**: unit and component tests for routing, list state, rename, toasts and focus; `App.integration` tests with an in-memory fake backend that mimics the server (ordering, auto-title, archive, busy and archived `409`); server tests for the derive function (with fuzz), first and second message rules, the privacy of default-titled conversations, contract tests, and a restart test. All web tests run in jsdom, **not a real browser**. A flaky server test (two ULIDs in the same millisecond) was found by review and fixed with an injected clock.
- **Security review**: no exploitable vulnerability. Fixed: invisible and bidi characters in derived titles, focus on the wrong toast, a silently dropped Undo, a stale `isActive` after archive, a draft wipe on `popstate`, base path validation.
- **P10-01 requirement** (added to that PRD): serve `index.html` for GET paths that are not `/api/*` and not files, keep a JSON 404 for unknown `/api/*`, and a CSP compatible with the History API.
- **Known unverified**: real-browser behavior (everything on the checklist below) and the real gateway. This report does not claim either works.

Manual walkthrough (for you). Use a temp database so data survives the restart: set `ANTON_DATABASE_PATH` to an absolute path such as `/tmp/anton-p2-08.sqlite` for **both** `pnpm dev:fake` runs (without it each run uses a fresh temp database and the history is gone by design). Never point it at a real database: the scripted model writes fake answers. Start `pnpm dev:fake` and `pnpm dev:web`, open `http://localhost:5173`:
- [ ] New chat, send a message: the URL becomes `/c/<id>`, the sidebar row gets the first message as its title, the stream keeps running.
- [ ] Reload mid-stream: the page reattaches and the answer continues from the start of the run.
- [ ] Kill the backend, restart it with the same `ANTON_DATABASE_PATH`, reload: the conversation and its messages are there.
- [ ] Reopen it from the sidebar, and check the open row is highlighted.
- [ ] Rename with the keyboard (F2, type, Enter; Escape cancels) and with the mouse. Try IME input: Enter during composition does not commit.
- [ ] Archive a conversation: it leaves the list and an Undo toast appears; Undo brings it back in the right place. Keyboard archive moves focus to Undo and returns it when the toast closes.
- [ ] Deep link: paste `/c/<id>` of an existing conversation into a new tab. An unknown id and a malformed id (`/c/abc`) show "This conversation no longer exists" with a link home (the network tab shows no request for the malformed one).
- [ ] Browser back and forward move between conversations and home, and the draft is not wiped by a `#fragment` skip link.
- [ ] Narrow window (drawer): open and close, focus goes into the drawer and returns, Escape closes it.
- [ ] 360 px wide: an archive toast does not cover the composer or the Send button.
- [ ] Load more with more than 30 conversations (create them with `infrastructure/scripts/p2-05-curl-flow.sh` or the API).
- [ ] VoiceOver: the toast is announced politely once, the row names read the title, the connection status is the only status role.
- [ ] Curl flow without the browser: `BASE_URL=http://127.0.0.1:3000 infrastructure/scripts/p2-05-curl-flow.sh` still passes.

Spec refs: FR-001, §10.5, §15 Phase 2.
