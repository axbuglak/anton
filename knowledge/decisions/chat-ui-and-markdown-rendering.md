---
type: Decision
title: "Chat UI, run state and Markdown rendering (P2-07)"
description: "Chat UI in apps/web/src/chat with a useRun state machine (seq dedupe, frame-batched deltas, authoritative final message, one recovery per incident by reload and replay from seq 0) and an in-house sanitizing Markdown renderer (typed AST to React elements, zero new dependencies); done except the real-browser check."
tags: [web, chat-ui, markdown, xss, sse, use-run, p2-07, security, a11y]
generated: { by: agent/mcp, at: "2026-12-02T23:23:30Z" }
status: stable
---

Full record: docs/adr/0018-chat-ui-run-state-and-markdown-rendering.md. Reference: docs/10_INTERFACES_AND_API.md (10.5), docs/04_TECH_STACK.md (4.2). Code: apps/web/src/chat (use-run.ts, chat-reducer.ts, run-stream.ts, history-loader.ts, components) and apps/web/src/chat/markdown. Status: done except the manual real-browser check and the real-gateway run (user-only); only jsdom tests exist and nothing was run against the real gateway.

## useRun and state
- useRun returns messages, status, error, isStopping, isReconnecting, historyState, historyTrimmed, canRetry, send, cancel, retry, reloadHistory (not the PRD's status/text/error/cancel). Status: idle, sending, streaming, completed, failed, cancelled.
- Reducer dedupes by seq. Deltas are batched once per animation frame. The final assistant.message text is authoritative. Error texts are fixed client-side strings keyed by code, never server text.
- Cancel: Stop sends cancelRun, shows Stopping, state changes on run.cancelled; a cancel before the 202 is sent once the run id is known. Unmount or conversation switch aborts the stream but never cancels the server run.
- Recovery: lost stream, 410 replay_gap and 404 run_not_found reload the conversation (activeRunId) then the history, and replay the run from seq 0, once per incident (a second failure shows connection_lost with Reload). 409 conversation_busy attaches to the running answer. A lost 202 adopts the local message only when history shows the sent text. Retry re-sends as a NEW user message (ADR-0015), only when provably not accepted or run.failed was retryable.
- History is walked from the oldest page to the end (server has no tail parameter): 50 pages x 200, 500 rendered messages, notice "Some messages are not shown."; newest may be missing past 10,000 messages. Session messages beyond 500 are not trimmed. The tail parameter is still deferred after P2-08 (owner: a hardening PRD with retention).
- The ChatController seam was replaced in P2-08: RoutedChat derives conversationId from the route and the first send replaces the URL with /c/:id; the useRun options (conversationId, onConversationCreated) and the adoption of a just-created conversation are unchanged. See decisions/conversation-navigation-and-history-ui.

## Markdown renderer (in-house, zero new dependencies)
- Typed AST to React elements, no HTML string. Tags: p br strong em code pre blockquote ul ol li a hr h3-h6. Links: http, https, mailto (no query) only; the real host is shown after the label; userinfo, non-ASCII hosts and invisible or bidi characters are rejected; rel noopener noreferrer nofollow. Images never rendered (link or alt text). No autolink. Raw HTML shown as text. Tables unsupported.
- Caps: 100,000 chars then plain text, 2000 blocks, nesting 3, inline work 40 steps per char. Unterminated fences render as open code blocks (streaming).
- Tests: hostile corpus, prefix test, seeded fuzz, complexity tests, mutation-checked. Lint no-restricted-syntax bans dangerouslySetInnerHTML and HTML-sink APIs (best effort; the real protection is that the only HTML path is the typed AST).
- Rejected: react-markdown with remark-gfm (103 transitive packages; revisit path: react-markdown 10.1.0 pinned, no rehype-raw, urlTransform allowlist, skipHtml, img to link), marked or markdown-it with DOMPurify (needs dangerouslySetInnerHTML, DOMPurify too new), user-event and jest-dom (fireEvent suffices; user-event too new).

## Components and a11y
Composer (Enter sends, Shift+Enter newline, IME-safe, counter, submission blocked while busy or history loading, Stop, draft restore), MessageList (role=log, aria-busy, stick-to-bottom with instant scroll, Jump to latest), MessageBubble (user plain text, assistant Markdown), RunNotice, RunAnnouncer (hidden polite region, transitions only, no second role=status).

## Security review
No XSS or auto-load path found. Fixed: link label spoofing, mailto header injection, incomplete lint ban list, test allowlist wider than the renderer. Limitation: lint bans are best effort.

## Known unverified and follow-ups
- Real-browser behavior (320 and 360 px, scroll sticking, focus rings, IME feel, SSE through the Vite proxy, VoiceOver) and the real gateway (Markdown output, consecutive user messages after retry, mid-answer cancel, long answers): rows added to docs/live-checks.md.
- Follow-ups: shared user-text validator in packages/shared used by the composer (today only the server catches invisible and control characters), server tail parameter for messages (a hardening PRD with retention), session cap trimming, tables, code copy button, virtualized list, draft persistence, real-browser e2e tests.
- P2-08 delivered the router, the list-caching decision (plain hooks) and the ChatController replacement; only the tail parameter and the history cap wording stay open.

# Related Concepts
- [Web client scaffold and typed API client (P2-06)](web-client-and-api-client.md): Builds the chat UI on the P2-06 client and shell and fulfils its P2-07 obligations (replay_gap and activeRunId recovery, sanitizing renderer); user-event and jest-dom were not added.
- [Untrusted content handling](../requirements/untrusted-content-handling.md): Model output is untrusted in the UI: a typed-AST Markdown renderer with no raw HTML, no images and restricted link schemes.
- [Send-message use case and run lifecycle (P2-04)](send-message-use-case.md): Relies on one active run per conversation (409 conversation_busy attach), terminal events and retry as a new user message.
- [Event contract and SSE transport (P2-03)](event-contract-and-sse.md): Consumes the event stream: seq dedupe, replay from seq 0 on reattach, authoritative final assistant.message.
