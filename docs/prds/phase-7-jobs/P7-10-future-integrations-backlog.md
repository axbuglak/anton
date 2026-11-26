# P7-10 — Future integrations backlog (not scheduled)

**Phase:** 7+ · **Status:** backlog. Do not start before the Phase 7 gate passes. Each item becomes its own PRD set when picked up.

All of them follow the P7-06 integration contract, go through the standard policy pipeline, and treat their content as untrusted.

## Gmail
- Official API with OAuth. Incremental sync using history IDs stored in `sync_cursors`.
- Order: read-only search and read first, then drafts. Send and delete come last and always need approval (spec §8.7).
- Email bodies are never logged. Attachments are out of scope initially.
- Open questions: OAuth app setup for a personal account, scopes (minimal), token storage.

## Goodnotes ingestion
- Use a supported export or backup path, so decide the path first (PDF or editable export).
- OCR and handwriting recognition quality must be measured on real notes, including equations and multilingual handwriting, before committing (spec §8.7).
- Likely the first candidate for an isolated worker process (spec §3.6) because of heavy and untrusted document processing.
- Output goes into the Obsidian vault or the index as a derived, rebuildable artifact with provenance.

## Marketplaces
- Official APIs and permitted user-assisted flows only. Scraping is never a critical dependency.
- Respect terms and rate limits. All purchases or listings need approval.

## Telegram history import
- User-exported archive only. Imported content enters the review queue as `imported`, never as confirmed memory.

## Shell and code execution (only if ever needed)
- Not in the first release. If required, follow spec §9.7: a separate sandbox, allowlisted commands, restricted mounts and network, resource limits, no Docker socket, approval for risky operations, audit.

## How to promote an item
1. Write an ADR with the use case, data flows and threat notes.
2. Answer the item's open questions with the user.
3. Split it into PRDs of size S or M, with security tests included.
