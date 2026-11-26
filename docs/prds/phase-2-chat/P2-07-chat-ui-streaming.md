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
- [ ] Message list, composer, `useRun` hook.
- [ ] Sanitized Markdown renderer. A test confirms that `<script>` and `javascript:` links are neutralised.
- [ ] Component tests with a mocked API client and scripted events (stream, error, cancel, reconnect).
- [ ] Manual checklist in the PR description.

## Acceptance criteria
- Streaming text appears incrementally; the final text matches the persisted message after reload.
- Cancel stops the stream and shows a cancelled state.
- Errors are visible and recoverable.

## Verification
Manual: ask a long question, cancel midway, reload and confirm the history matches. Test with the fake provider and then the real gateway.

Spec refs: FR-001, FR-003, §10.5, §9.6 (untrusted output).
