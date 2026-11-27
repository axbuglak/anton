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
- id
- conversation_id
- status
- provider_id
- model_id
- started_at
- completed_at
- error_code nullable
- usage metadata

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

