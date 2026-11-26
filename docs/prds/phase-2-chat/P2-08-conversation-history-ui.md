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

## Tasks
- [ ] Sidebar, routing, rename, archive and undo.
- [ ] Reattach to an active run on load.
- [ ] Component tests for list states and reattach.
- [ ] Update the README with the Phase 2 manual checklist.

## Acceptance criteria (phase 2 gate)
- User can create and reopen conversations; history survives a backend restart.
- Responses stream; errors and active state are visible.
- Backend is usable without the browser (P2-05 curl script still passes).
- Typecheck, lint and tests are green; docs updated.

## Verification
Full manual walkthrough: new chat, send, reload mid-stream, restart the backend, reopen, archive, undo.

Spec refs: FR-001, §10.5, §15 Phase 2.
