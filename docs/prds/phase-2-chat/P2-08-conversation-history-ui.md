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
