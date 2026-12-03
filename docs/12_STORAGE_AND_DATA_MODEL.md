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
- id
- run_id
- tool_id
- arguments_json
- result_json or result reference
- status
- started_at
- completed_at
- idempotency_key
- error metadata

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
- id
- content
- category
- source_type
- source_reference
- confidence/status
- created_at
- updated_at
- review_status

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

