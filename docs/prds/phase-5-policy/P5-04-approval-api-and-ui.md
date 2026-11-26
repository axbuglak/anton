# P5-04 — Approval API and UI

**Phase:** 5 · **Depends on:** P5-03, P3-08 · **Size:** M

## Goal
The user can see exactly what Anton wants to do and approve or reject it.

## Scope
- API: `GET /api/v1/approvals` (filter by status), `POST /api/v1/approvals/:id/approve`, `POST /api/v1/approvals/:id/reject` (spec §10.3). Approve calls `decide` then triggers `resumeRun`.
- Approval card in the chat: tool name, human-readable summary, the exact arguments (formatted, not truncated beyond a readable limit, with the full hash visible on expand), expiry countdown, Approve and Reject buttons.
- A pending-approvals indicator in the shell, so the user finds approvals from other conversations.
- Stale state handling: if the approval expired or was already decided, the card shows that, with no action possible.
- Keyboard accessible, with a clear destructive-action styling and no auto-focus on Approve.

## Out of scope
Push notifications for approvals (P9-03). Approve-all or "remember my choice" (deliberately not included).

## Design
- The UI renders the server-provided summary and arguments. The client never composes what is being approved.
- The approve endpoint takes only the approval ID and an optional echo of the argument hash. A mismatch is rejected, so the user approves what they saw.

## Tasks
- [ ] Routes with schema validation and tests (unknown ID, wrong state, hash mismatch).
- [ ] Approval card and pending list, with component tests.
- [ ] End-to-end test: ask for note creation, see the card, approve, see the note, see the audit trail (P5-05).

## Acceptance criteria
- A high-risk tool cannot execute without an approval in the UI or API.
- Rejecting returns control to the model with a declined result.
- Approval and execution are linked in the stored records.

## Verification
Manual: ask Anton to create a note, reject once, then approve once.

Spec refs: FR-006, NFR-007, §10.5, §15 Phase 5.
