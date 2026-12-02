# ADR-0012: SQLite foundation on node:sqlite

- Status: Accepted
- Date: 2026-12-02

## Context

P2-01 gives every later persistence PRD one tested base: a connection factory, a migration runner, a transaction helper and the first schema (`conversations`, `messages`, spec §12.2). Spec §4.3 asks for a mature binding chosen after checking the Node version and the target platforms (macOS for development, Linux or Raspberry Pi for deployment), WAL, and backups that are consistent. Spec §12.5 forbids recreating or silently resetting the database.

The database will hold conversation text, so it is personal data. Raw SQLite and file system error messages can quote paths or row data, and errors get logged.

## Decision

### Structure

```mermaid
flowchart TD
  subgraph server["apps/server (composition root)"]
    Main["main.ts"] --> Start["startDatabase"]
    Main --> Closer["createShutdownCloser"]
    Cfg["loadConfig: ANTON_DATABASE_PATH"] --> Main
  end
  subgraph pkg["packages/database"]
    Open["openDatabase"]
    Migrate["migrateDatabase"]
    Load["loadMigrations + scanMigrationSql"]
    Backup["backupDatabase / pruneBackups"]
    Tx["withTransaction"]
    Files[("migrations/*.sql")]
  end
  Start --> Open
  Start --> Migrate
  Migrate --> Load
  Load --> Files
  Migrate --> Backup
  Migrate --> Tx
```

`packages/database` imports no other workspace package. `apps/server` wires it. Nothing consumes the database yet: P2-02 adds the repositories.

### Binding

- The built-in `node:sqlite` (`DatabaseSync`). No dependency was added. The engine range is `>=24.15 <25` (root `package.json`). The code uses `enableDefensive` and guards the call with a `typeof` check.
- FTS5: not covered by any test or code in this PRD. A throwaway check on the development machine (Node 24.19.0, `CREATE VIRTUAL TABLE ... USING fts5(...)` on an in-memory database) succeeded. That is a single data point on one platform, so FTS5 on the Linux or Pi build is **to be verified in P4-03**, which first needs it.

### Connection (`openDatabase`)

- Pragmas: `journal_mode = WAL` and `synchronous = NORMAL` for file databases, `foreign_keys` on, `busy_timeout` 5000 ms by default. Each is read back, and a pragma that did not take effect fails with `database_pragma_failed`, because SQLite silently ignores pragmas it cannot honour. An in-memory database must report `memory` as its journal mode.
- `enableDefensive(true)` is set. `trusted_schema` is **not** turned off: FTS5 triggers and `json_valid` CHECKs may need it, and turning it off now would be a guess. Revisit in P4-03.
- Open path rule: an absolute file path or exactly `:memory:`. Rejected with `invalid_database_path`: relative paths, `file:` URIs, `?`, `#`, NUL, and a trailing separator. `node:sqlite` reads URI filenames, so `file:` and `?mode=` would otherwise act as options. The rejected value is never echoed in the message.
- File modes: the database file is created with 0600 first, and SQLite copies that mode to `-wal` and `-shm`. Directories this package creates are 0700. Existing directories are never chmod-ed.
- The server config default is `storage/anton.sqlite` (the spec's `data/anton.sqlite` is not used: the project's gitignored runtime directory is `storage/`). `ANTON_DATABASE_PATH` overrides it, and a blank value means the default. A relative path resolves against the repository root, not the current directory, so `pnpm dev` (runs in `apps/server`) and `pnpm start` agree. `:memory:` is accepted for tests.

### Migrations (`migrateDatabase`)

- Numbered, forward-only SQL files in `packages/database/migrations/`, named `NNNN_snake_case.sql`, numbered 0001, 0002, ... without gaps. Anything else in the directory (dotfiles aside) stops startup instead of being skipped.
- `schema_migrations(version, name, checksum, applied_at)`. The checksum is sha256 of the BOM-stripped, LF-normalized text, so a CRLF checkout does not look like an edited file.
- Startup fails with a typed error and writes nothing when: an applied migration's checksum differs (`checksum_mismatch`), a pending migration is older than the newest applied one (`out_of_order`), or the database holds a version this build does not know (`database_ahead`). All of this is validated before the first write.
- Each migration runs inside the runner's `withTransaction`, together with its `schema_migrations` row. Under the write lock the runner checks again whether another process applied it first.
- A scanner (`scanMigrationSql`) rejects `BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`, `VACUUM`, `ATTACH`, `DETACH` and `PRAGMA` as the first word of a statement, and unterminated strings, comments, identifiers and trigger bodies, **before anything executes**. Consequence: a migration cannot carry its own transaction control or pragmas. A SQLite table rebuild that needs `PRAGMA foreign_keys = OFF` cannot be written as a plain migration today. The first PRD that needs one must add a documented mechanism (for example a runner-level, explicitly named rebuild step) and record it in its own ADR.
- Migration 0001 was edited in place before it was ever applied or committed. From this commit it is frozen: any later change is a new migration.

### Backups

- A file database that already has applied migrations is backed up with `VACUUM INTO` before pending migrations run. A fresh or in-memory database is not backed up. `VACUUM INTO` reads a consistent snapshot including the WAL, which copying a live file does not.
- Location: `backups/` next to the database file (`storage/backups/`), named `anton-<utc>-before-NNNN[-k].sqlite`, mode 0600. `-k` numbers a name collision.
- Retention by file modification time, and only files matching that exact name pattern are ever deleted. After a **successful** migration 5 backups are kept. A hard cap of 20 is enforced when a backup is created, so a migration that always fails under a restart loop cannot fill the disk. Pruning happens only after success, so a failing migration never costs an old backup. The backup just taken is never deleted, so a wrong clock cannot remove it. If pruning fails after a successful migration, the result carries `retentionFailed: true` and the migration is not failed.
- These are same-disk safety copies against a bad migration. They are not off-disk or periodic backups. P10-02 owns real backup, restore and the restore procedure.
- Backups contain conversation data. Deleting a conversation (the retention and deletion policy PRD, still to be written) must also purge it from old backups.

### Errors

- `DatabaseError` carries a code: `invalid_database_path`, `database_open_failed`, `database_pragma_failed`, `transaction_misuse`, `rollback_failed`, `invalid_migration_files`, `checksum_mismatch`, `database_ahead`, `out_of_order`, `migration_failed`, `backup_failed`. `MigrationError` and `TransactionError` are subclasses.
- Messages are fixed text plus a migration version or name. Causes from SQLite or the file system are reduced by `safeCause` to `{ name, code? }`, where the code must be a short `[A-Za-z0-9_]` string. Raw messages and stacks are dropped because they can quote paths or data. Never log `error.cause` or the stack of a `DatabaseError`. `main.ts` prints only the code and the fixed message and exits with the startup-failure code. The startup log line holds file base names, versions and a backup flag, never full paths.

### Transactions (`withTransaction`)

- `BEGIN IMMEDIATE`, so a busy database fails at the start instead of in the middle of the callback. Commit on success. On failure roll back and rethrow the original error. If rollback itself fails, a `TransactionError` (`rollback_failed`) wraps both errors.
- Synchronous callbacks only. If the callback returns a thenable, the transaction is rolled back, the promise's later rejection is swallowed so it cannot crash the process as unhandled, and `TransactionError` (`transaction_misuse`) is thrown. Work the callback started before its first `await` has already run and is rolled back. Work after an `await` runs outside any transaction, and the type signature turns a promise-returning callback into `never` to catch this at compile time.
- No nesting: a call while a transaction is open throws `transaction_misuse`. Savepoints wait for a real need.

### Schema 0001

- IDs are prefixed ULIDs with a minimal `CHECK (id GLOB 'conv_?*')` or `'msg_?*'`. Timestamps are UTC ISO strings with a `CHECK` that SQLite parses the value and formats it back to the same text (`strftime(...) IS value`), because a GLOB cannot tell `2026-03-04` from `9999-99-99`.
- `messages.sequence` (INTEGER, `>= 1`) with `UNIQUE (conversation_id, sequence)` is **added beyond spec §12.2**. Order within a conversation cannot come from the id (ULIDs from the same millisecond are not ordered), the clock or rowid (not stable across `VACUUM`). P2-02 assigns it inside one transaction as `max(sequence) + 1`, and the constraint is the backstop.
- `messages.conversation_id` is `ON DELETE RESTRICT`: deleting a conversation must delete its messages explicitly, so a deletion cannot be an accident of a cascade and the deletion PRD can handle backups and files deliberately.
- `messages.role` is one of `system`, `user`, `assistant`, `tool`. `messages.status` is one of `streaming`, `complete`, `failed`, `cancelled`. Content and provider metadata are JSON text guarded by `json_valid`.

### Server wiring

- `startDatabase` opens, migrates, and on a migration error closes the handle and rethrows without touching the file. `main.ts` does this before `listen`, so a failed migration stops the server before it accepts a request. If anything after opening fails, the handle is closed. Graceful shutdown stops the HTTP server first, then closes the database, even if closing the server fails.

## Alternatives

- **better-sqlite3.** Mature and fast, but it is a native addon: it needs a prebuilt binary or a compiler on macOS and on Linux/ARM, adds a build-script approval (the workspace blocks dependency build scripts), and is one more thing to keep in step with the Node version. The built-in module needs none of that. Rejected for now. If `node:sqlite` proves limiting, `SqliteDatabase` is a thin interface at the package edge, and the swap is contained to `packages/database`.
- **A migration framework or ORM.** Rejected: the need is a forward-only list of SQL files, and a framework would add a dependency and its own conventions to a security-sensitive layer.
- **Let migrations manage their own transactions and pragmas.** Rejected: atomicity with the `schema_migrations` row and the single-transaction guarantee depend on the runner owning the transaction. The cost is stated under Migrations.
- **A plain file copy for backups.** Rejected: a copy of a live WAL database can be inconsistent.
- **`ON DELETE CASCADE` for messages.** Rejected: see Schema 0001.
- **Ordering by message id or rowid.** Rejected: see Schema 0001.
- **Down migrations.** Rejected: untested down paths are false comfort. The pre-migration backup is the way back.

## Consequences

- Persistence work in P2-02 and later has one migration path, one transaction helper and database-level checks for ids, timestamps, roles and statuses.
- Spec §4.3 (`docs/04_TECH_STACK.md`) says not to pick an experimental API merely to avoid a dependency. The Node stability level of `node:sqlite` was not re-verified for this ADR, so this is a flagged deviation risk: recheck the Node documentation when upgrading Node, and fall back to better-sqlite3 behind `SqliteDatabase` if the module is withdrawn or its API breaks.
- Node must be at least 24.15. `.nvmrc` pins 24.22.3.
- A single writer process is assumed. Beyond `busy_timeout` and the in-transaction re-check of applied migrations there is no multi-process locking design.
- The Docker image (P10-01) must ship `packages/database/migrations/` (the runner reads the `.sql` files from disk, they are not bundled), run as a non-root user and mount a writable storage volume.
- A table rebuild needing `foreign_keys = OFF` needs a mechanism that does not exist yet (see Migrations).
- Backups sit on the same disk, are not periodic, and hold conversation text.

### Follow-ups

- P2-02: repositories use `withTransaction`, assign `sequence` inside it, and rely on the CHECKs rather than duplicating them.
- P4-03: verify FTS5 on macOS and Linux, and revisit `trusted_schema`.
- P10-01: ship the migrations directory, run non-root, writable volume.
- P10-02: off-disk and periodic backups, restore procedure, and a restore test.
- Retention and deletion PRD: deleting conversations must also purge old backups.
