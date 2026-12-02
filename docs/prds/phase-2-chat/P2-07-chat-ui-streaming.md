# P2-07 — Chat UI with streaming

**Phase:** 2 · **Depends on:** P2-06 · **Size:** M

## Goal
The user can type a message, watch the answer stream in, and cancel it.

## Scope
- Message list: user and assistant bubbles, Markdown rendering (sanitized), code blocks.
- Composer: send on Enter, newline on Shift+Enter, disabled while a run is active, Cancel button during a run.
- Streaming: subscribe to run events; append `assistant.delta` incrementally; reconcile with the final `assistant.message`.
- States: sending, streaming, failed (readable error and retry), cancelled.
- Auto-scroll that does not fight the user when they scroll up.

## Out of scope
Conversation list (P2-08), tool activity (P3-08), approvals (P5-04).

## Design
- A single `useRun` hook owns the event subscription and exposes `{ status, text, error, cancel }`. Components stay presentational.
- Markdown is rendered with a sanitizing renderer. Model output is untrusted, so no raw HTML.

## Tasks
- [x] Message list, composer, `useRun` hook: `apps/web/src/chat/` (`MessageList`, `MessageBubble`, `Composer`, `RunNotice`, `RunAnnouncer`, `ChatView`, `ChatController`, `use-run.ts`).
- [x] Sanitized Markdown renderer. Tests confirm that `<script>` and `javascript:` links are neutralised: `apps/web/src/chat/markdown/` (typed AST to React elements, hostile corpus, prefix test, seeded fuzz, complexity tests, mutation-checked).
- [x] Component tests with a mocked API client and scripted events (stream, error, cancel, reconnect): `apps/web/src/testing/` (fake client, scripted runs, fixtures) and the `*.test.tsx` files next to the components.
- [x] Manual checklist in the PR description: written below under Completion notes, to be copied into the PR. The checklist itself is **not yet run**.

## Acceptance criteria
- [x] Streaming text appears incrementally; the final text matches the persisted message after reload. Covered with jsdom tests (deltas batched per frame, the final `assistant.message` is authoritative, reload shows the saved text). Not seen in a real browser.
- [x] Cancel stops the stream and shows a cancelled state (`Stopping…`, then `run.cancelled`, partial text kept and marked Stopped). Covered with jsdom tests.
- [x] Errors are visible and recoverable (fixed texts keyed by code, Retry only when the message was provably not accepted or the failure was retryable, Reload after a lost stream). Covered with jsdom tests.

## Verification
- [ ] Manual: ask a long question, cancel midway, reload and confirm the history matches. Test with the fake provider and then the real gateway. **Pending**: not done in a real browser, and the real gateway is a user-only task. Only jsdom tests exist.

## Completion notes

Decisions and deviations are recorded in [ADR-0018](../../adr/0018-chat-ui-run-state-and-markdown-rendering.md). Summary:
- **`useRun` returns `{ messages, status, error, isStopping, isReconnecting, historyState, historyTrimmed, canRetry, canSend, send, cancel, retry, reloadHistory }`**, not `{ status, text, error, cancel }`. History, the optimistic user message and the streaming answer are reconciled in one place. State machine: `idle | sending | streaming | completed | failed | cancelled`, a reducer with `seq` dedupe, deltas batched once per animation frame, and the final `assistant.message` text is authoritative.
- **The composer textarea stays enabled during a run, but submission is blocked** (same intent as "disabled while a run is active"). Submission is also blocked while history loads. Enter sends, Shift+Enter inserts a newline, IME composition never sends, and the draft is restored when a send was not accepted.
- **Recovery** (P2-06 obligations): a lost stream, `410 replay_gap` and `404 run_not_found` reload the history and `activeRunId` and replay the run from `seq` 0, once per incident. A second failure shows `connection_lost` with Reload. `409 conversation_busy` attaches to the running answer. A lost `202` adopts the local message only when the history shows the sent text.
- **Leaving never cancels the run.** An unmount or conversation switch aborts the stream only. Stop sends `cancelRun`, shows `Stopping…`, and the state changes on `run.cancelled`.
- **Retry re-sends as a new user message** (ADR-0015), only when the message was provably not accepted or `run.failed` was retryable. After a lost stream only Reload is offered.
- **Errors** are fixed client-side strings keyed by code; server text is never shown.
- **Markdown renderer written in-house, zero new dependencies.** Tags `p br strong em code pre blockquote ul ol li a hr h3-h6`. Links: `http`, `https` and `mailto` (without a query) only, the real host is shown after the label, userinfo, non-ASCII hosts and invisible or bidi characters are rejected. Images are never rendered (a link or the alt text). No autolink, raw HTML is shown as text, tables are not supported. Caps: 100,000 characters (then plain text), 2000 blocks, nesting 3, inline work 40 steps per character. An unterminated fence renders as an open code block, so a stream looks right. Rejected: `react-markdown` with `remark-gfm` (103 transitive packages) and `marked` or `markdown-it` with DOMPurify (needs `dangerouslySetInnerHTML`, DOMPurify too new).
- **No `@testing-library/user-event` or `jest-dom`**: the newest `user-event` was less than 14 days old at decision time, and `fireEvent` suffices. No new dependencies at all.
- **History limits**: the server has no tail parameter, so history is read from the oldest page to the end, capped at 50 pages of 200 and 500 rendered messages, with the notice "Some messages are not shown." The newest messages can be missing past 10,000 messages. Messages beyond the 500 cap are not trimmed during a session.
- **Accessibility**: `role="log"` list with `aria-busy`, a visually hidden polite region that announces transitions only and never deltas (no second `role="status"`), stick-to-bottom with instant scrolling that stops when the person scrolls up, and a Jump to latest button.
- **Lint**: `no-restricted-syntax` in `apps/web` bans `dangerouslySetInnerHTML` and the HTML-sink APIs. Best effort: the real protection is that the only HTML path is the typed AST.
- **Security review**: no XSS or auto-load path found. Fixed: link label spoofing, `mailto` header injection, an incomplete lint ban list, a test allowlist wider than the renderer's.
- **Follow-ups**: move the user-text validator to `packages/shared` and use it in the composer (today only the server catches invisible and control characters, with its own `invalid_text` message), a server tail parameter for messages, tables, a copy button on code blocks, a virtualized list, draft persistence.
- **Known unverified**: real-browser behavior (layout at 320 and 360 px, scroll sticking, focus rings, IME feel, SSE through the Vite proxy, VoiceOver) and the real gateway. This report does not claim either works.

Manual checklist (copy into the PR description). Start with `pnpm dev:fake` and `pnpm dev:web` in two terminals, open `http://localhost:5173`, then repeat the marked items against the real gateway (user only):
- [ ] Ask a long question: text streams in incrementally and Markdown (lists, code) renders while streaming.
- [ ] Scroll up mid-stream: the view is not pulled down, and Jump to latest appears and works.
- [ ] Cancel midway: `Stopping…` then Stopped, the partial text stays. Reload: the history matches (partial text kept, marked Stopped).
- [ ] Stop the backend mid-stream: Reconnecting… appears, then a failure with Reload. Restart the backend and press Reload: the saved history appears.
- [ ] Ask for code and list answers: code blocks and lists render, the rest of the page is unchanged.
- [ ] Paste hostile text (`<script>alert(1)</script>`, `<img src=x onerror=alert(1)>`, `[click](javascript:alert(1))`, `![x](https://example.com/a.png)`): no script runs, no image loads (check the network tab), links show a safe host.
- [ ] Enter sends, Shift+Enter inserts a newline, IME composition (for example Japanese or Chinese input) does not send on Enter.
- [ ] Light and dark themes, and a 360 px wide window (and 320 px): no horizontal scroll, composer and Stop button reachable, visible focus rings.
- [ ] VoiceOver: transitions are announced (started, completed, stopped, failed), the streaming text is not read out character by character.
- [ ] Real gateway (user only): repeat the long question, cancel and reload with the real model, see the rows added to `docs/live-checks.md`.

P2-08 inherits: see the "Inherits from P2-07" note in that PRD.

Spec refs: FR-001, FR-003, §10.5, §9.6 (untrusted output).
