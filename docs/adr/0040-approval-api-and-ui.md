# ADR-0040: Approval API and UI

- Status: Accepted
- Date: 2026-12-10

## Context

P5-03 pauses a run and exposes `decideApproval`, but only code can call it. P5-04 lets the user see what Anton wants to do and decide, over HTTP and in the web app (FR-006, spec 10.3). The PRD asks for the exact arguments, while ADR-0038 keeps approval rows free of arguments and the logs and audit free of them.

## Decision

- Routes (`apps/server/src/api/approval-routes.ts`, Zod-validated, behind the loopback Host and Origin policy of ADR-0016, so a foreign Origin is refused like every other write): `GET /api/v1/approvals?status=` (closed status list, default `pending`, at most 100 rows, oldest first), `GET /api/v1/approvals/:id`, `POST /api/v1/approvals/:id/approve` and `/reject`. There is no bulk route, no approve-all and no "remember my choice".
- The actor is the constant `user` supplied by the server. The body schemas are strict: the approve body holds only a **required** `argumentsHash`, the reject body is empty. A body with `actor`, `status` or any other key is a 400.
- Decisions call `decideApproval` (decide, event, `resumeRun`). Results: `200 {outcome:"decided", status, resumed}`; unknown id 404 (`not_found`); a decision that cannot apply 409 with a fixed code `approval_stale` (already decided, run not paused, revoked) or `approval_expired` (overdue); an echoed hash that differs from the stored hash 409 `approval_hash_mismatch`, checked before anything changes. At approve time the server also re-verifies that the persisted call still matches the approval hash and is shown in full (the `mismatch`, `unavailable` and truncated states answer 409 `approval_not_reviewable` and nothing is decided). Reject needs neither. Malformed input is 400. Error texts are fixed and never echo content.
- **Showing the exact arguments.** Approval rows still store only the hash and the summary. The detail response (only) carries `arguments`, read at request time from the persisted assistant tool-call row of the paused run (the same row resume rebuilds from). The server re-parses the call with the tool's own `parseInput`, recomputes `hashToolCall` and requires it to equal the approval's hash (constant-time compare). Only then are the parsed arguments shown, as canonical JSON formatted with two-space indentation, passed through the configured redactor, capped at 200,000 characters (above the 50,000 character tool maximum with room for JSON escapes, so a legitimate call is shown in full) with an explicit `truncated` flag. Otherwise `arguments.state` is `mismatch` (a call of that tool exists but no hash matches) or `unavailable` (no call, run gone, unreadable), and the UI offers no Approve. A closed approval answers `not_shown`: the arguments are served only while the approval is pending. They are never in a list, an event, a log line or a stored row.
- Two small read additions: `ApprovalRepository.listByStatus` (SQLite and in-memory, contract-tested), and `createApprovalQueries` which builds DTOs (display name and risk come from the tool registry, never from the model).
- UI (`apps/web/src/approvals`, no new dependency): `ApprovalCard` (tool display name, risk, server summary, the arguments in a visibly separate bordered `pre` block, countdown from the server `expiresAt` through an injectable clock, the full hash behind a `details` expander), Approve and Reject buttons, destructive styling for Approve at medium and high risk, no autofocus, keyboard operable, focus moves to the outcome text after a decision. No optimistic updates: buttons disable while a request is in flight (one request at a time, guarded synchronously) and the card changes only from the server answer. A closed, expired, mismatched or vanished approval shows its state and offers no action. All text goes through `displayText` and React text children, never HTML or Markdown.
- Shell: an `ApprovalsProvider` polls the pending list every 5 seconds (and at once when the open run is `awaiting_approval`), a header link with a count badge goes to the `/approvals` route (the in-house router), and the chat shows the cards of the open conversation inline. A failed poll keeps the last list.

## Alternatives

- **Store the arguments on the approval row**: rejected, ADR-0038 (personal data in an audit table with its own deletion problem).
- **Put the arguments in the `approval.required` event**: rejected, events are replayed, buffered and could reach logs or other clients.
- **Show only the summary and the hash**: kept as the fallback when the call cannot be verified (`unavailable`, `mismatch`), where Approve is not offered.
- **Server-sent updates for the badge instead of polling**: deferred. Polling a small indexed list is simpler, and the run events already refresh the open conversation.
- **Trust the stored call without re-hashing**: rejected, the re-check is what makes "what you saw is what runs" hold.

## Consequences

- The user can now reject and approve through the UI or HTTP; with `OBSIDIAN_WRITE_ENABLED` and a writable folder the first end-to-end write is possible. Verified with the fake provider, generated vaults, temp SQLite and jsdom only. The real gateway and a real browser have not been used (live check pending, `docs/live-checks.md`).
- The detail response is the one place arguments leave the store: a reviewer of a later auth PRD (P5-06) must treat it as sensitive. A call shown shortened (only abnormal sizes) **cannot be approved**: the card offers Reject only and the server refuses approve with 409 `approval_not_reviewable`.
- There is no audit trail of decisions yet (P5-05) and no auth (P5-06): the routes rely on loopback and the Origin policy only.
- The pending list is limited to 100 rows and returns `hasMore`, which the page shows as a note. Each DTO carries `overdue` (pending past its expiry by the server clock) and the badge does not count overdue rows. Pagination can come with a retention PRD.
- Accepted: client and server clocks may differ, so the countdown can be off by the skew. The server is authoritative (it refuses an overdue decision). `displayText` can differ from the real arguments (runs of combining marks are cut, a long line gets an ellipsis, hidden characters become a visible mark). That is display only: the hash still binds the full text.
- A failed decision (network, 5xx) returns the card to a working state with a note. A 404 shows "gone". A definite 409 refusal closes the card and the detail is read again, so a decision made in another tab shows its closed state.
