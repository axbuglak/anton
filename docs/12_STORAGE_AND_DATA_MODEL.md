# 12. Storage and Data Model

## 12.1 Storage responsibilities

### SQLite
Operational and structured application data.

### Obsidian
Human-readable knowledge and notes.

### Filesystem
Uploaded files, temporary processing artifacts, backups and optional audio files subject to retention policy.

## 12.2 Suggested entities

These are conceptual entities, not a final migration script.

### conversations
- id
- title
- created_at
- updated_at
- archived_at nullable

### messages
- id
- conversation_id
- role
- content representation
- created_at
- provider metadata where safe
- status

### runs
Implemented in P3-01 (migration `0002_runs.sql`, [ADR-0020](adr/0020-durable-run-state-machine-and-startup-reconciliation.md)).
- id (prefix `run_`)
- conversation_id (RESTRICT)
- status (11 values, see 6.4)
- provider_id
- model_id nullable
- user_message_id and assistant_message_id nullable, linked once
- started_at, updated_at
- completed_at nullable, set exactly when the status is terminal
- error_code and error_retryable nullable, only with `failed`
- finish_reason nullable, only with `completed`
- input_tokens, output_tokens, cost_usd nullable (usage; tokens both present or both NULL, cost only with tokens, allowed on any terminal status)

A partial unique index allows one run per conversation in a transient status (`awaiting_approval` included).

### run_transitions
Implemented in P3-01. One row per state change, never updated.
- run_id and sequence (primary key, sequence starts at 1)
- from_status (NULL only for sequence 1)
- to_status
- at
- reason (1 to 64 characters, the list lives in the domain so a new reason needs no migration)

### tool_executions
Implemented in P3-03 (migration `0003_tool_executions.sql`, [ADR-0022](adr/0022-tool-execution-pipeline.md)). It stores IDs, a hash, sizes and statuses only. It does not store arguments, results or error text: they are personal data, audit rows hold IDs, hashes and statuses only, and the result the model saw is kept as a tool-result message in the conversation. This replaces the earlier sketch (`arguments_json`, `result_json`).
- id (prefix `exec_`)
- run_id (RESTRICT)
- idempotency_key, unique, 1 to 100 characters, built as `${runId}:${callOrdinal}` from the run ID and a per-run call ordinal (not from the provider call id)
- tool_id nullable, 1 to 64 characters (NULL only for the `unknown_tool` rejection; the name is not stored)
- status: `running`, `succeeded`, `rejected`, `failed`, `timed_out`, `cancelled`, `interrupted`
- rejection_reason nullable, only with `rejected`: `unknown_tool`, `invalid_arguments`, `disabled`, `permission_denied`, `policy_denied`, `duplicate_call`
- failure_code nullable, only with `failed`: `tool_threw`, `output_schema_mismatch`, `output_not_json`, `output_too_large`
- arguments_hash nullable, lowercase hex SHA-256 over a version prefix, the tool ID and the canonical parsed arguments. Required for every status except `rejected`; never set when `tool_id` is NULL
- result_chars nullable, set exactly with `succeeded`
- truncated, INTEGER 0 or 1 (default 0), 1 only with `succeeded`
- started_at, completed_at (set exactly when the status is not `running`)

There is no `conversation_id` column (reach it through the run) and no duration column (`completed_at` minus `started_at`). Indexes: `tool_executions_by_run (run_id, started_at, id)` and a partial index `tool_executions_running` on `id` where the status is `running`. The partial index serves startup recovery, which marks those rows `interrupted` and never replays them. Deletion order for retention, because every foreign key is `RESTRICT`: `tool_executions`, `run_transitions`, `runs`, `messages`, `conversations`.

### approvals
- id
- run_id
- tool_execution_id
- argument_hash
- summary
- status
- created_at
- expires_at
- decided_at
- decision_actor

### jobs
- id
- type
- payload_json
- status
- scheduled_at
- attempts
- max_attempts
- lease_until
- idempotency_key
- last_error
- created_at
- updated_at

### memories
Implemented in P4-07 (migration `0005_memories.sql`, [ADR-0034](adr/0034-memory-records-and-provenance.md)).
- id (prefix `mem_`), content (3 to 1000 characters), match_key (comparison form, partial unique index over non-rejected rows)
- category: `semantic` or `episodic`
- origin: `direct_user_statement`, `imported` or `model_inference` (decided by the application)
- confidence: `high`, `medium` or `low` (derived from the origin)
- review_status: `pending_review`, `confirmed` or `rejected`
- source_type (`message`, `conversation`, `note`), source_ref, source_conversation_id (a `message` source has both, the others only the reference). No foreign key: a memory outlives its conversation
- created_at, updated_at

`memories_fts` is an external-content FTS5 table over the view of confirmed rows only, kept in step by triggers (one update trigger with two ordered statements). A deleted memory is removed (hard delete). `memory_events` is the audit trail (memory id, kind, actor, from and to status, content hashes, time) with no text and no foreign key.

### integration_accounts
- id
- integration_id
- enabled
- configuration metadata (never raw secrets)
- created_at
- updated_at

### sync_cursors
- integration_id
- cursor_name
- cursor_value
- updated_at

### audit_events
- id
- actor
- event_type
- resource_type
- resource_id
- metadata_json
- created_at

## 12.3 Database rules

- Use migrations.
- Add appropriate indexes and foreign keys.
- Use transactions for multi-record state transitions.
- Store timestamps consistently, preferably UTC.
- Use stable application IDs.
- Do not leak database row shapes into client APIs.
- Avoid storing huge binary files in SQLite unless there is a specific reason.
- Define retention and deletion behavior.

## 12.4 SQLite operational considerations

- Use WAL where appropriate.
- Keep the database on a local disk.
- Understand that WAL does not make SQLite a multi-host database.
- Ensure backups account for WAL state; use SQLite's backup facilities or a safe quiesced backup process.
- Monitor database size and checkpoint behavior.
- Avoid long-running write transactions.

## 12.5 Migrations

Every schema change must be versioned and reversible where practical. Startup should apply migrations safely and report migration errors clearly. Never silently recreate or delete the user's database.


---

