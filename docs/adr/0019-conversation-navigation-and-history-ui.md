# ADR-0019: Conversation navigation and history UI

- Status: Accepted
- Date: 2026-12-03

## Context

P2-08 is the last PRD of Phase 2. It turns the single-chat UI of P2-07 into a multi-conversation client: a sidebar with the list, rename and archive with Undo, a route per conversation (`/c/:id`) so reload and deep links work, reattaching to a running answer on open, and an automatic title. [ADR-0018](0018-chat-ui-run-state-and-markdown-rendering.md) left four items for this PRD: the router decision, the list caching decision, replacing the `ChatController` seam, and the server tail parameter for messages.

Constraints from earlier decisions:

- The URL is input. A path, a fragment or a stored link can be hostile, and the client holds no orchestration logic and no credentials ([ADR-0017](0017-web-client-and-api-client.md)).
- Conversation titles are text from the user (and now from their first message). They are untrusted for rendering and must never be markup.
- Leaving a conversation aborts the stream but never cancels the run ([ADR-0018](0018-chat-ui-run-state-and-markdown-rendering.md)).
- The API has no list of archived conversations and no tail parameter ([ADR-0016](0016-conversation-http-api.md)).
- Error text shown to the person is always a fixed client-side string. Server text is never displayed.
- Real-browser behavior is not covered by any test: all web tests run in jsdom.

## Decision

### Structure

```mermaid
flowchart TD
  Main["main.tsx"] --> Router["RouterProvider (route store)"]
  Router --> Shell["AppShell"]
  Router --> Toasts["ToastRegion (after AppShell)"]
  Shell --> Sidebar["ConversationSidebar"]
  Shell --> Routed["RoutedChat (conversationId from the route)"]
  Sidebar --> ListHook["useConversationList (reducer, list-state.ts)"]
  Routed --> View["ChatView"]
  View --> Run["useRun (unchanged seam)"]
  Routed -->|first send creates a conversation| Replace["navigate replace to /c/:id (adoption)"]
  Run -->|created, accepted, terminal| Refresh["list refresh"]
  Refresh --> ListHook
  ListHook --> Client["packages/api-client"]
  Run --> Client
```

`ChatController` is removed. `RoutedChat` derives `conversationId` from the route and passes the same `useRun` options as before (`conversationId`, `onConversationCreated`). `onConversationCreated` now navigates with replace, and the hook's adoption keeps the live stream and the draft, so creating a conversation on the first send does not reset the view. `HistoryState` gained `not_found`.

### Routing: an in-house History API router

No dependency. `apps/web/src/routing/` holds the route type and parser (`route.ts`), the store (`route-store.ts`), the provider and a `Link`.

| Rule              | Behavior                                                                                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Route type        | `AppRoute = home \| conversation(id) \| not_found`                                                                                                                             |
| Pathname decoding | Never decoded. `/c/conv_ab%63` is `not_found`, so no decoding trick reaches a valid id                                                                                         |
| Id validation     | The shared `conversationIdSchema`. A malformed id is `not_found` and makes zero requests                                                                                       |
| Shape             | `/` is home, `/c/:id` is a conversation, a trailing slash is tolerated, extra segments are `not_found`                                                                         |
| Base path         | Validated at creation. A path outside the base is `not_found`                                                                                                                  |
| Navigation        | Typed only: `navigate(route)`, never a string URL, so there is no open redirect and no `javascript:` target                                                                    |
| `navigationId`    | Bumps on push and on `popstate` to a different route. It does not bump on replace or on a `popstate` to the same route (a `#fragment` skip-link jump), so a draft is not wiped |
| Store             | `createRouteStore` read through `useSyncExternalStore`                                                                                                                         |
| `Link`            | Handles only plain left clicks. Modified clicks (new tab, download) keep the browser's behavior                                                                                |

Dev deep links work through Vite's SPA fallback (the `^/api/` proxy does not swallow `/c/...`). Production serving has a requirement for P10-01, see Consequences.

### Conversation list: plain hooks and a reducer

`useConversationList` over `list-state.ts`, with no query library. Page size 30 and a "Load more" button.

| Rule             | Behavior                                                                                                                                                        |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mergeFirstPage` | The first page replaces the head. The old tail beyond the page's last key is kept whenever the page has a `nextCursor`, so a refresh does not drop loaded pages |
| `insertSorted`   | A restored or new row goes to its place in the list order (updated time, then id)                                                                               |
| Tombstones       | An archived row is remembered, so Undo restores a removed row even if it was the last loaded one                                                                |
| Rename           | Optimistic: the new title shows at once and is an override until the server answers. A failure rolls back and shows a fixed text                                |
| Archive          | Pessimistic: the row leaves the list after the server confirms                                                                                                  |
| Pending guard    | One action per id at a time                                                                                                                                     |
| Refresh          | Coalesced with a generation counter. A response from an older generation is dropped. A failed background refresh keeps the stale items                          |
| Triggers         | Conversation created, send accepted, run reached a terminal state, archive or restore. No polling                                                               |
| Failure text     | Fixed client-side `ActionResult` texts (`LIST_ACTION_MESSAGES`), never server text                                                                              |

### Sidebar

List, rename (F2 or a button, Enter commits, Escape cancels, IME-safe, optimistic), archive with Undo, New conversation and Load more. The open row has `aria-current`. Titles are rendered as text only, inside `<bdi>` so a right-to-left title cannot reorder the surrounding UI. A title with no visible characters shows "Untitled conversation".

### Toasts

`apps/web/src/toast/`, rendered after `AppShell`.

| Rule        | Behavior                                                                                                                                             |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Queue       | FIFO, one toast visible                                                                                                                              |
| Time        | 6 s (`TOAST_DURATION_MS`). Hover or focus pauses the timer and keeps the remaining time                                                              |
| Escape      | Closes the toast only when focus is inside it                                                                                                        |
| Live region | `aria-live="polite"` **without a role**. The connection indicator keeps the only `role="status"`                                                     |
| `show()`    | Returns the toast id, or `null` when the toast was dropped                                                                                           |
| Caps        | Toasts without an action: at most 5 queued. Undo toasts are never dropped silently (hard ceiling 20)                                                 |
| Focus       | After a **keyboard** archive, focus moves to the matching toast's Undo button and returns when the toast closes. A mouse archive does not move focus |

### Archive and Undo

```mermaid
sequenceDiagram
  participant P as Person
  participant S as Sidebar
  participant L as useConversationList
  participant A as API
  participant T as ToastRegion
  P->>S: Archive (button or key)
  S->>L: archive(id)
  L->>A: PATCH archived true
  A-->>L: 200
  L-->>S: row removed, tombstone kept
  S->>T: show("Conversation archived", Undo)
  Note over S: open conversation? navigate home (replace)
  P->>T: Undo
  T->>S: run Undo
  S->>L: restore(id)
  L->>A: PATCH archived false
  A-->>L: 200
  L-->>S: insertSorted(tombstone row)
```

Archiving the open conversation navigates home with replace. The typed draft stays in the composer. This is accepted, not a bug (a draft is not lost, and it is not sent anywhere).

### Seam behavior

- Switching conversations aborts the old stream but never cancels the run.
- Opening a conversation with `activeRunId` reattaches and replays from `seq` 0.
- An unknown or malformed id shows "This conversation no longer exists" with a link home. Malformed ids make zero requests.

### Server change: auto-title (amends ADR-0016)

On the first message of a conversation whose title still equals the default `New conversation`, the server sets the title to the message text:

1. Collapse whitespace to single spaces.
2. Strip control, bidi, zero-width and other invisible characters.
3. Truncate to 60 code points and add `…` when it was cut.
4. If nothing visible remains the title is left unchanged.

Rules: an explicit title is never overwritten. A rename failure is logged by error code only and never fails the send. Documented edge: a person who explicitly set the title `New conversation` before the first message gets auto-titled.

**Consequence by design:** conversation DTOs, list responses and the sidebar now carry the start of the person's first message. A secret pasted at the start of a first message would appear in the title. This is accepted and recorded as a known limitation. There is no redaction logic, because a heuristic would give false assurance. The logs still hold no text (request logs have the path only).

Tests: derive unit tests (including a fuzz run through `normalizeTitle`), first and second message rules, a privacy test for default-titled conversations, contract tests, and a restart test (`history-survives-restart.integration.test.ts` starts the real server twice on one temporary database and reads the history back).

## Alternatives

- **`react-router` 8.5.3.** Rejected: 8 days old (the project pins only versions others have seen), it pulls `cookie-es` and `route-pattern`, and the app has two routes. Revisit when more than a few routes exist.
- **`wouter`.** Rejected: small, but still a dependency for two routes, and its string URL navigation is the open-redirect shape the typed API avoids.
- **TanStack Query 5.108.4 for the list.** Rejected: too new to pin, and the list needs custom merge, tombstone and coalescing rules that a generic cache would not remove.
- **Optimistic archive.** Rejected: the row would reappear on failure and a toast with Undo for an archive that did not happen is wrong. Rename is optimistic because rollback is trivial and local.
- **Polling the list.** Rejected: one user, one tab. Refresh runs on the events that change the list.
- **A server tail parameter in this PRD.** Deferred (see below): it needs server, shared, client and loader changes and belongs with retention.
- **Redacting secrets from derived titles.** Rejected: a pattern list cannot be complete, and a partial list suggests a safety it does not give. Documented instead.
- **Smart titles from the model.** Out of scope: a model call per conversation, and cost and failure handling. Later.
- **A toast with a role (`status` or `alert`).** Rejected: it would make a second `role="status"` next to the connection indicator and doubles announcements. A polite live region without a role is enough.

## Consequences

- Reload and deep links work on a conversation. A reload mid-stream reattaches and replays the answer.
- History survives a backend restart. This is proven by an automated test (two real server starts on one temporary database) and by jsdom tests, **not seen in a real browser**.
- Titles are derived from the first message, so list and DTO responses contain user text. Treat the list endpoint as carrying message content in any later logging, export or multi-user design.
- **Production serving requirement (P10-01).** The server must answer `index.html` for GET paths that are not `/api/*` and not files, keep a JSON `404` for unknown `/api/*`, and send a CSP compatible with the History API. Without the fallback, a reload on `/c/:id` returns `404` in production. Recorded in [P10-01](../prds/phase-10-deployment/P10-01-docker-image-and-compose.md).
- The in-house router is ours to maintain. It is small (route type, parser, store, `Link`) and fully tested, and it is replaceable behind `AppRoute` and `navigate`.

### Deferred, with the owner

| Item                                                                                                                                                                                                             | Owner                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Tail parameter for messages: history is walked from the oldest page (50 pages of 200, 500 rendered), so the newest messages may be missing past 10,000 messages. Needs server, shared, client and loader changes | a hardening PRD with retention |
| A list of archived conversations and a restore after the Undo toast is gone (ADR-0016 has no archived list)                                                                                                      | later (needs an API change)    |
| Cross-tab sync of the list                                                                                                                                                                                       | later                          |
| Virtualized list and message list                                                                                                                                                                                | later                          |
| Production SPA fallback, JSON 404 for unknown `/api/*` and the CSP                                                                                                                                               | P10-01                         |
| Router replacement if more than a few routes exist                                                                                                                                                               | when the route count grows     |
| Real-browser end-to-end tests                                                                                                                                                                                    | a later PRD (known gap)        |

### Known gaps

| Gap                                                                                | Note                                                      |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Archived conversations cannot be listed or restored after the Undo toast is gone   | ADR-0016 has no archived list                             |
| No cross-tab sync                                                                  | A second tab shows a stale list until it refreshes        |
| Empty "New conversation" rows if a create succeeds but the send fails              | The row stays until archived                              |
| No virtualization                                                                  | Fine for 30-row pages and 500 rendered messages           |
| The draft carries into home after archiving the open conversation                  | Accepted                                                  |
| The toast position uses a clearance CSS variable that is not verified in a browser | Check at 360 px (manual checklist)                        |
| Vite `preview` (port 4173) is not in the Origin allowlist                          | Already noted in ADR-0017                                 |
| A secret at the start of a first message appears in the title                      | Accepted, no redaction logic (see the auto-title section) |

### Known unverified

- **Real-browser behavior**: focus handling, the drawer at narrow widths, toast placement, IME, VoiceOver, and browser back and forward. The jsdom `App.integration` tests use an in-memory fake backend that mimics the server (ordering, auto-title, archive, busy and archived `409`). They are **not a real browser**.
- **The real gateway**: not involved in this PRD, and the title logic does not depend on the model, so no new row is needed in `docs/live-checks.md`.

Phase 2 gate: automated checks green, manual browser walkthrough and live gateway run pending (user).

### Security review (summary)

No exploitable vulnerability found. Checked: no HTML sink for titles (text inside `<bdi>`), no string URL navigation, no decoding of the pathname, ids validated before any request, fixed error texts, no storage of drafts or titles in the browser. Fixed during review:

- Invisible and bidi characters in derived titles (stripped on the server).
- Focus moved to the wrong toast's Undo button after an archive.
- An Undo toast could be dropped silently when the queue was full.
- A stale `isActive` flag on the row after archive.
- A draft wipe on `popstate` to the same route.
- The base path was not validated.

### Review findings

A flaky server test was found by review: two conversations created in the same millisecond have ULIDs with no defined order, so the list order test depended on timing. It was fixed with an injected clock. Other findings from the review are the fixes listed above.

## Date and status

2026-12-03, Accepted.
