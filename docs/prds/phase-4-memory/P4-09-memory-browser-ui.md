# P4-09 — Memory and knowledge browser UI

**Phase:** 4 · **Depends on:** P4-07, P2-08 · **Size:** S

## Goal
A basic UI to search knowledge and manage memories. This is the "basic memory/knowledge search view" from spec §1.3.

## Scope
- Search box over notes and memories, with snippets, source path and trust label.
- Memory list with filters (confirmed, pending review) and actions: confirm, reject, edit, delete.
- Index status panel (note count, last indexed, errors) with a Reindex button.
- Sources shown under assistant answers that used retrieval ("Used: note path…").

## Out of scope
Editing vault notes in the browser. A graph view.

## Design
- Pure UI over the existing API. Note text is rendered through the sanitizing Markdown renderer.

## Tasks
- [x] Search view, review queue, status panel, source chips (ADR-0036). Not done: the per-conversation retrieval toggle control (pending), chips after a page reload (the message DTO has no run id), and chips as links to the search.
- [x] Component tests for each state (jsdom, fake client).
- [x] Add the Phase 4 manual checklist to the README.

## Acceptance criteria (phase 4 gate)
- Search returns relevant paths and snippets; read returns content.
- Path traversal is blocked (security tests pass).
- The index can be rebuilt from the UI and the API.
- Note content is treated as untrusted data.
- Docs updated, tests green.

## Verification
Manual walkthrough of search, review queue and reindex.

Spec refs: §1.3, §10.5, §15 Phase 4.
