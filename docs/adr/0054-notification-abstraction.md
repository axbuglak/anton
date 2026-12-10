# ADR-0054: Notification abstraction

Status: Accepted. Date: 2026-12-10.

## Context

P7-05 needs one way to tell the user something (a fired reminder, an approval that waits, a dead-lettered job, a broken integration), independent of the channel. Telegram (P7-07) and Web Push (P9-03) come later. The architecture diagram draws `jobs ──► notifications`, and lists no separate package for it. The per-run SSE `EventBus` (ADR-0014) serves a run's clients and is the wrong lifetime and audience.

## Decision

- **Place:** `packages/jobs/src/notifications` (the diagram's arrow). No new package. The vocabulary and text rules (`Notification`, kinds, caps, link and label cleaning, `NotificationError`) are in `domain/src/notification.ts`. `jobs` may import `domain` and `database` only, so the service has no vendor or server dependency.
- **Strategy:** `NotificationChannel { id, interruptive, deliver }`. `NotificationService` stores the record first, then fans out to every channel. A channel that throws or rejects is reported as `{ channelId, errorClass }` (the class name, never the message) and never loses the record or stops the others. The first channel is the in-app one (`createInAppChannel`): an in-process listener set that feeds the SSE route. Later channels add themselves in `apps/server/src/wire-notifications.ts`.
- **Record:** table `notifications` (migration 0015): `ntf_` ULID id, an integer `seq` as list cursor, kind (`reminder`, `approval_needed`, `job_failed`, `integration_error`), title (1 to 80), body (0 to 200), link, `occurrences`, created, updated, read. CHECKs repeat the caps and the kind list (a test links the list to the domain). The link must be an in-app path (`/approvals`, `/c/conv_x`): no scheme, host, query or `//`.
- **Rules**
  - _Collapse:_ a SHA-256 fingerprint of kind, title, body and link. A partial unique index allows one UNREAD row per fingerprint. An identical notification while one is unread raises `occurrences` and `updated_at` (one transaction). Once read, the next identical one is a new row.
  - _Rate limit:_ new rows per kind in a sliding window (default 10 per 10 minutes, `ANTON_NOTIFY_RATE_LIMIT_MAX`). Collapsed repeats do not count, so a flood of identical errors is one row, and a flood of different ones is capped. A dropped notification is logged by kind only.
  - _Quiet hours:_ `ANTON_NOTIFY_QUIET_HOURS=22:00-07:00` in `ANTON_NOTIFY_TIME_ZONE` (an IANA name, default UTC; a window may wrap midnight). Quiet hours hold back only `interruptive` channels (push, Telegram). The in-app list and stream are not interruptive: they only show when the user looks. A repeat (`updated`) never interrupts again.
  - _Retention:_ read rows older than `ANTON_NOTIFY_RETENTION_DAYS` (default 90, 0 keeps) are pruned at start and daily. Unread rows are never pruned.
- **No private content (the main rule):** callers pass ids and labels only. Typed helpers build the text from fixed phrases plus values that pass `safeNotificationLabel` (`[A-Za-z0-9_.:-]{1,64}`, else `unknown`): `notifyJobFailed({ jobId, type, attempts })`, `notifyApprovalNeeded({ approvalId, toolId })`, `notifyIntegrationError({ integration, code })`. The approval summary, tool arguments, message text and job payloads are never passed. The raw `notify({ kind, title, body, link })` exists for callers that write their own fixed text (a reminder's title was written by the user). Every field is also cleaned (control, bidi and invisible characters removed, whitespace collapsed) and cut to the caps in the domain and again in SQL. The cap limits size; it cannot recognise a secret, so the rule is on the caller, and a test proves the approval and dead-letter paths leak neither arguments nor payload.
- **Reminders:** P7-02 defines its own `ReminderNotifier` port and is not merged. The service offers `notifyReminder(title, link?)`, which P7-02 adapts in one line.
- **Hooks:** `wireJobs` gets an `onDeadLetter` option, called after the existing log line, which `start-server` points at `notifyJobFailed`. `ChatServiceDeps.onApprovalRequired` is called from `parkRun` right after `approval.required` is published (ids only, a throw is contained and logged), pointed at `notifyApprovalNeeded` with the link `/approvals`. A run that pauses with no client connected still tells the user.
- **API (all behind the default-deny auth hook, CSRF applies to POST):** `GET /api/v1/notifications?unread=&limit=&before=` (newest first, 1 to 100, default 30; `before` is a `seq` cursor; the body carries the total `unreadCount`), `POST /api/v1/notifications/:id/read` (idempotent, 404 for an unknown id), `POST /api/v1/notifications/read-all`, `GET /api/v1/notifications/stream` (SSE). There is no route that creates, edits or deletes a notification.
- **Stream:** the same conventions as the run stream (ADR-0014): one slot in the shared `SseConnectionRegistry` (so the 32-connection cap counts both kinds and shutdown closes both), the shared bounded `SseWriter`, a 15 s heartbeat, a `retry:` hint, headers as for the run stream. Frames are `event: notification` with single-line JSON `{ change: "created" | "updated", notification, unreadCount }`. It is live only, with no ids and no replay: a client lists again after a reconnect (the web client does so on `onReconnect`). That is simpler than a durable event log and loses nothing, because the list is the source of truth.
- **Client:** `api-client` gets `listNotifications`, `markNotificationRead`, `markAllNotificationsRead` and `streamNotifications` (reconnect with jittered backoff, never ends by itself, stops at 401). The web shell gets a bell with the unread count from the server and a disclosure panel (Escape closes, labelled region, count in the accessible name, phone layout). All notification text is rendered as plain text only; a link is followed only when `parseRoute` knows it.

## Alternatives

Reuse the run `EventBus` (per-run lifetime, replay semantics, wrong audience). A durable event log with `Last-Event-ID` (more machinery than a list-then-stream needs). A new `packages/notifications` (the architecture lists none, and `jobs` already points at it). Rate limiting in memory (lost on restart, and the limit would not cover the collapse transaction). Putting the approval summary in the body (it is derived from model arguments).

## Consequences

- A flood of the same failure is one list entry with a count. A flood of different notifications of one kind is capped, so a bug cannot fill the table.
- A second process would not see in-app events live (the listener set is in-process). Anton runs one process, and the list still shows everything.
- Quiet hours matter only once an interruptive channel exists (P7-07, P9-03). Until then they are configuration with tested behaviour and no visible effect.
- Residual risk: a caller that passes secret text as a label to `notify` bypasses the rule. Typed helpers are the intended path, and review must check new callers.
- The migration number is provisional and is renumbered at merge.

## Review fixes

- **Approvals are never dropped by the limit:** `approval_needed` has its own cap (200 per window, never below the configured one). Any rate-limited notification of any kind is logged by kind only.
- **A repeat moves up:** a collapse gives the row a new highest `seq` (the column is a plain `INTEGER PRIMARY KEY`, not AUTOINCREMENT; `id` is the identity), so ordering and the `before` cursor remain one key. The stream frame carries the new `seq`.
- **Reminders carry no user text:** `notifyReminder(scheduleId, link?)` stores the fixed title "Reminder" and the body "A reminder fired (<id>)". The user-authored message never enters a notification. A non-label-shaped id becomes `unknown`.
- **Raw `notify` is internal:** the package index exports only the typed helpers (`createNotificationService`); `createRawNotificationService` stays internal for the service's own tests.
- **Web:** list answers carry a request counter (stale ones are dropped) and are merged by id and `seq` with frames that arrived meanwhile; a frame never sets `loaded`. A dead stream (401, abandoned) marks the bell stale and Retry restarts it; after a 401 the AuthGate locks the app, which unmounts the provider, and pairing mounts a fresh one. The keep limit (200) hides "Load older". Failed marks show an action error separate from list freshness. The always-on live region was removed. Focus stays on the item after Mark read, and returns to the bell after a link opens.
