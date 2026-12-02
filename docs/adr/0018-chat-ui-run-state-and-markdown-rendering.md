# ADR-0018: Chat UI, run state and Markdown rendering

- Status: Accepted
- Date: 2026-12-02

## Context

P2-07 puts the first chat UI on the P2-05 API and the P2-06 client. A person types a message, watches the answer stream in, can stop it, and sees a readable state when something fails. Conversation lists and routing are P2-08, tool activity is P3-08, and approvals are P5-04.

Constraints from earlier decisions:

- The model's output is untrusted (spec §9.6, `requirements/untrusted-content-handling`). `dangerouslySetInnerHTML` is banned by lint (ADR-0017), and the production CSP (P10-01) allows no inline scripts and only `img-src 'self' data:`.
- The server owns the run. `sendMessage` returns `202` with a `runId`, the events come from a GET-only SSE route with `Last-Event-ID` replay, a conversation has at most one active run (`409 conversation_busy`), and a retry is a new user message (ADR-0015).
- The final `assistant.message` carries the full persisted text, so deltas are a preview and the final text is the truth (ADR-0014).
- The client holds no orchestration logic and no credentials. Errors must not echo server text (ADR-0017).
- P2-06 left obligations for this PRD: handle `410 replay_gap` and a `404 run_not_found` on reattach by reloading messages, reattach through `activeRunId`, resume from the last received `seq`, a sanitizing renderer, and `user-event` and `jest-dom` (decided below).

## Decision

### Structure

```mermaid
flowchart TD
  Controller["ChatController (holds activeConversationId)"] --> View["ChatView"]
  View --> Hook["useRun (state machine)"]
  View --> List["MessageList (role=log)"]
  View --> Composer["Composer"]
  View --> Notice["RunNotice"]
  View --> Announcer["RunAnnouncer (hidden polite region)"]
  List --> Bubble["MessageBubble"]
  Bubble -->|assistant only| Md["Markdown (typed AST to React elements)"]
  Hook --> Client["packages/api-client"]
  Hook --> Reducer["chat reducer (seq dedupe)"]
  Hook --> Batcher["frame batcher (one render per frame)"]
```

All of it lives in `apps/web/src/chat/`. Components stay presentational: `useRun` owns history, the send, the event subscription and cancel for one conversation, and the reducer holds all state transitions.

- **`ChatController`** (removed in P2-08, see [ADR-0019](0019-conversation-navigation-and-history-ui.md): `RoutedChat` derives the id from the route) holds `activeConversationId`. This is the seam P2-08 replaces with routing (`onConversationCreated` becomes a navigation). When the first message creates a conversation, the hook adopts the new id so the live stream is not reset by the id change.
- **`ChatView`** wires the list, the notice, the announcer and the composer to one `useRun`.

### `useRun` and the state machine

`useRun` returns `{ messages, status, error, isStopping, isReconnecting, historyState, historyTrimmed, canRetry, canSend, send, cancel, retry, reloadHistory }`. This differs from the PRD's `{ status, text, error, cancel }`: the hook owns the whole message list because history, the optimistic user message and the streaming answer must be reconciled in one place (see Alternatives).

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> sending: send
  sending --> streaming: 202 accepted / attach to active run
  sending --> failed: send rejected (not accepted)
  streaming --> completed: run.completed
  streaming --> failed: run.failed / stream lost
  streaming --> cancelled: run.cancelled
  completed --> sending: send
  failed --> sending: send / retry
  cancelled --> sending: send
```

Rules:

- **Status** is `idle | sending | streaming | completed | failed | cancelled`. `isStopping` and `isReconnecting` are flags on top of `streaming`, not extra states.
- **Dedupe by `seq`.** The reducer applies an event only when its `seq` is above `lastSeq`. The client package already drops duplicates, and the reducer repeats the check because a recovery replays from `seq` 0 over state that already holds part of the answer.
- **Frame batching.** `assistant.delta` text goes to a frame batcher, not to the reducer. The batcher flushes once per animation frame through `deltaFlushed`, so a fast stream costs one render per frame. Pending text lives in the batcher, never in React state. Any non-delta event flushes the batcher first, so order is kept.
- **Cancel.** The Stop button sends `cancelRun`, the state shows `Stopping…`, and the state changes to `cancelled` only on the `run.cancelled` event. If Stop is pressed before the `202` arrives, the cancel is sent the moment the run id is known. A failed cancel request clears `Stopping…` and shows an error. Double clicks send one request (a ref is set synchronously).
- **Leaving.** An unmount or a conversation switch aborts the history load, the send and the stream, but never cancels the server run. Opening the conversation again finds the run through `activeRunId` and replays it.
- **Errors** are fixed client-side strings keyed by code (`error-messages.ts`: a `Record` over every `ApiErrorCode`, so a new server code does not compile until it has a text, and `SAFE_RUN_ERROR_MESSAGES` for run errors). The text of an error event or a response is never shown.

### Reconciliation rules (deltas and the final message)

| Situation                                       | Result                                                                                                                            |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Deltas arrive                                   | Appended to the assistant message being built, once per frame                                                                     |
| `assistant.message` arrives                     | Its `text` replaces the built text. The final text is authoritative, so a missed or reordered delta can never leave wrong content |
| `run.completed`, `run.failed`, `run.cancelled`  | Terminal. Flush pending deltas, then set the status. Partial text is kept for `failed` and `cancelled`                            |
| History reload while a message is `streaming`   | The streaming row is replaced by what the server saved. A run still active is followed again from `seq` 0                         |
| Local user message and the history that follows | The local message is adopted (kept key, server id) only when history shows the sent text. Otherwise it is dropped                 |
| A message `status` of `failed` or `cancelled`   | Shown in the bubble as Failed or Stopped, with the partial text kept                                                              |

### Recovery flow

```mermaid
flowchart TD
  Trouble["stream abandoned, protocol error, replay_gap, run_not_found"] --> Once{"first failure<br/>in this incident?"}
  Once -- yes --> Reconnecting["show Reconnecting…"]
  Reconnecting --> Reload["getConversation, then load history"]
  Reload --> Active{"activeRunId?"}
  Active -- none --> Done["show saved history, idle or terminal"]
  Active -- run --> Replay["replay the run from seq 0"]
  Replay --> Event{"an event arrived?"}
  Event -- yes --> Clear["incident cleared"]
  Event -- no, fails again --> Lost
  Once -- no --> Lost["connection_lost with a Reload action"]
```

- Recovery runs **once per incident**. An incident ends when an event arrives again. A second failure inside the incident shows `connection_lost` with a Reload button and does not loop.
- The conversation is read before the history. A run that ends between the two reads then shows up as finished history, while the other order could pair a stale `streaming` row with "no active run".
- History is read **from the oldest page to the end** because the server has no tail or descending parameter. Caps: 50 pages of 200, and the newest 500 messages are rendered (`MAX_RENDERED_MESSAGES`). A capped history shows the notice "Some messages are not shown." Past 10,000 messages the newest ones may be missing, because the page cap ends the walk before the end. That needs a server tail parameter (deferred, see below).
- `409 conversation_busy` on send is not an error: the hook reloads and attaches to the running answer, and the draft stays in the composer.
- **Lost `202`.** If the send's response is lost (network error after the request left), the hook reloads. It adopts the local message only when the history shows the sent text. Otherwise the message is shown as not accepted.
- **Retry** sends the text again as a **new** user message, and only when the message was provably not accepted or `run.failed` was retryable. Consecutive user messages are by design (ADR-0015). After a lost stream the original may already be answered, so the notice offers Reload and not Retry.

### Markdown renderer

An in-house sanitizing renderer in `apps/web/src/chat/markdown/` with **zero new dependencies**. The text is parsed into a typed AST (`types.ts`) and the AST is turned into React elements. There is no HTML string at any point, so there is nothing to sanitize afterwards: the only HTML path is the typed AST.

Used for assistant messages only. User messages are plain text.

| Aspect             | Rule                                                                                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Allowed tags       | `p br strong em code pre blockquote ul ol li a hr h3 h4 h5 h6` (headings start at `h3`, the page owns `h1` and `h2`)                                       |
| Link schemes       | `http`, `https`, `mailto` only. `mailto` is accepted without a query (no header injection)                                                                 |
| Link display       | The real host is shown after the label, so a label cannot pose as another site. Rejected: userinfo, non-ASCII hosts, invisible, bidi and filler characters |
| Link attributes    | `target="_blank"`, `rel="noopener noreferrer nofollow"`, URL length at most 2048                                                                           |
| Images             | Never rendered and never loaded. Shown as a link or as the alt text                                                                                        |
| Autolink           | None. A bare URL stays text                                                                                                                                |
| Raw HTML           | Shown as text                                                                                                                                              |
| Text size          | 100,000 characters (`MAX_ASSISTANT_TEXT_LENGTH`): longer text is shown as plain text, unparsed                                                             |
| Blocks             | At most 2000. The rest is plain text                                                                                                                       |
| Nesting            | At most 3 levels of lists and quotes. Deeper content is flattened into plain text                                                                          |
| Inline work        | 40 steps per input character, depth at most 6. The budget bounds a hostile input to linear work                                                            |
| Unterminated fence | Rendered as an open code block, so a streaming answer looks right while the closing fence has not arrived                                                  |
| Tables             | Not supported (shown as text)                                                                                                                              |

Tests: a hostile corpus (script tags, `javascript:` and `data:` links, entities, bidi, mailto injection, image tricks, deep nesting), a prefix test (every prefix of every corpus entry renders safely, which is what a stream produces), seeded fuzz, complexity tests, and an `assertSafeDom` check on every rendered tree. The test suite was **mutation-checked**: the safety checks were temporarily broken to confirm the tests fail. The helper allowlist in tests is the same as the renderer's allowlist.

### Components

- **Composer**: Enter sends, Shift+Enter inserts a newline, IME composition never sends, a limit counter, submission blocked while the run is busy or history is loading (the textarea stays enabled so the person can keep typing), a Stop button during a run, and the draft is restored if the send was not accepted.
- **MessageList**: `role="log"`, `aria-busy` while streaming, stick-to-bottom with instant scrolling (no smooth animation under a changing layout) that stops following when the person scrolls up, a "Jump to latest" button, and empty, loading, error and trimmed states.
- **MessageBubble**: user text is plain, assistant text is Markdown. States Sending, Failed and Stopped.
- **RunNotice**: the readable error with Retry or Reload, and `Reconnecting…`.
- **RunAnnouncer**: a visually hidden `aria-live="polite"` region that announces **transitions only** (started, completed, stopped, failed), never deltas. It is the only live region for the run: there is no second `role="status"`.

### Lint

The web `no-restricted-syntax` rule bans `dangerouslySetInnerHTML` and the HTML-sink APIs (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `createContextualFragment`, `document.write` and `writeln`, also through bracket access and destructuring). This is **best effort**: a lint rule cannot see every way to reach a sink. The real protection is structural, because the only path from model text to the DOM is the typed AST.

### Dependencies

**None added to the app.** For tests only, `@testing-library/react` `fireEvent` suffices: `@testing-library/user-event` and `jest-dom` are **not** added. At decision time the newest `user-event` was less than 14 days old, and the project pins only versions old enough to have been seen by others. P2-06 said "add them when the composer needs them"; the composer tests are covered with `fireEvent` (including composition events), so the need was not concrete.

## Alternatives

- **`react-markdown` with `remark-gfm`.** Rejected: 103 transitive packages for a renderer whose subset is small, and every one is part of the XSS surface. If tables or more syntax are wanted later: `react-markdown` 10.1.0 pinned, no `rehype-raw`, a `urlTransform` allowlist, `skipHtml`, and images turned into links.
- **`marked` or `markdown-it` with DOMPurify.** Rejected: it needs `dangerouslySetInnerHTML` (banned), and the current DOMPurify release was too new to pin under the project's age rule.
- **A `useRun` that returns `{ status, text, error, cancel }`** (the PRD text). Rejected: history, the optimistic user message and the streaming answer must be reconciled in one place, and the list needs messages, not one text.
- **Disabling the textarea during a run** (the PRD text). Replaced by blocking submission. The intent is the same (no second send while busy), and the person can still write the next question.
- **`EventSource` in the hook.** Already rejected in ADR-0017.
- **Rendering every delta.** Rejected: a fast stream would re-parse and re-render Markdown hundreds of times per second. One render per frame is enough.
- **Smooth scrolling for stick-to-bottom.** Rejected: it fights a layout that grows every frame.
- **Cancelling the server run on unmount.** Rejected: leaving the page is not a decision to stop. The run continues and a later visit reattaches.
- **A client-side retry that edits the original message.** Rejected: ADR-0015 makes a retry a new message, and the server has no edit endpoint.

## Consequences

- The first chat flow works against `pnpm dev:fake` and `pnpm dev:web`, and is covered by jsdom tests with scripted runs (stream, error, cancel, reconnect, replay gap, lost `202`, busy attach).
- A hostile model answer cannot add script, load an image, spoof a link target, or inject a `mailto` header. The residual risk is a bug in the renderer or the parser; the corpus, the prefix test and the fuzz tests exist to find it.
- The renderer is ours to maintain. Unsupported syntax (tables, nested emphasis in odd positions, reference-style links) is shown as text. That is a visible limit, not a safety gap.
- A very long conversation shows only the newest 500 loaded messages, and a conversation over 10,000 messages may miss the newest ones until the server gets a tail parameter.
- Retry creates consecutive user messages. The gateway must accept them (open check in `docs/live-checks.md`).
- The shared user-text validator is not used client-side, so invisible and control characters are caught only by the server. The error is shown with its own message (`invalid_text`).

### Known unverified

- **Real-browser behavior**: layout at 320 and 360 px, stick-to-bottom, focus rings, IME feel, light and dark themes, VoiceOver, and SSE through the Vite proxy. All tests run in jsdom. The manual checklist is in the PRD's completion notes.
- **The real gateway**: nothing here was run against it. How real Sonnet output looks in the renderer, whether it accepts consecutive user messages, and how a mid-answer cancel behaves are user-only checks (`docs/live-checks.md`).

### Security review (summary)

No XSS or auto-load path found. Fixed during review:

- **Link spoofing**: the label could name a different site than the target. The real host is now shown after the label, and userinfo, non-ASCII hosts and invisible, bidi and filler characters are rejected.
- **`mailto` header injection**: `mailto:` links with a query (`?cc=`, `?body=`) are rejected.
- **Incomplete lint ban list**: more HTML-sink APIs were added to `no-restricted-syntax`.
- **Wider test allowlist**: the DOM safety helper allowed more than the renderer emits, so a regression could have passed. It now equals the renderer's allowlist.

Documented limitation: the lint bans are best effort. Checked and clean: no `dangerouslySetInnerHTML`, no image loads, fixed error text, no server text in the UI, no storage of drafts or messages in the browser.

### Deferred, with the owner

| Item                                                                                                          | Owner                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Routing (`/c/:id`): replace `ChatController` state, `onConversationCreated` becomes navigation, keep adoption | P2-08, done ([ADR-0019](0019-conversation-navigation-and-history-ui.md)): `ChatController` removed, `RoutedChat` navigates with replace |
| Conversation list, list caching decision (query library or plain hooks), router decision                      | P2-08, done: plain hooks and a reducer, in-house router (ADR-0019)                                                                      |
| Server tail or descending parameter for messages, then drop the oldest-to-end walk and the 10,000 limit       | still deferred: a hardening PRD with retention (ADR-0019)                                                                               |
| Keep the `useRun` seam (`conversationId`, `onConversationCreated`) unchanged when routing arrives             | P2-08, done: the options are unchanged                                                                                                  |
| Move the user-text validator to `packages/shared` and use it in the composer                                  | later                                                                                                                                   |
| Trim messages beyond the 500 cap during a session                                                             | later                                                                                                                                   |
| Tables in Markdown (see Alternatives for the path)                                                            | later                                                                                                                                   |
| Copy button on code blocks                                                                                    | later                                                                                                                                   |
| Virtualized message list                                                                                      | later                                                                                                                                   |
| Draft persistence across reloads                                                                              | later                                                                                                                                   |
| Real-browser end-to-end tests                                                                                 | a later PRD (known gap)                                                                                                                 |
| Production serving, CSP and security headers                                                                  | P10-01                                                                                                                                  |
