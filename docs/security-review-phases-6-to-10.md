# Phases 6 to 10 security review

Status: gate review of the combined main (composition of MCP, jobs, notifications, Telegram, Home Assistant, the PWA and desktop shell, push, and the production deployment). Per-PRD reviews happened earlier; this one looks at how the pieces compose. Read-only review: no live request was sent to a running server, and no real Telegram, Home Assistant, MCP server, browser, phone, Tauri build or container was run. Decision records: ADR-0044 to ADR-0064 and ADR-0070 to ADR-0072.

## Outcome

No critical or high finding. L1, L3 and L4 were fixed in the same change as this document. M1 and L2 stay open and are accepted for now; L5 is a documentation note.

Method: source read plus `pnpm exec vitest run apps/server/src/security` (16 files, 179 tests, all pass). No fresh HTTP probe was run (see "Not verified").
Result: no critical or high finding. One medium, several low.

## Findings

### M1 (medium) No global kill switch, and the scheduler and push have no toggle

- apps/server/src/integrations/integration-registry.ts (toggle model), apps/server/src/wire-jobs.ts:146-167 (scheduler starts unconditionally when schedules exist), apps/server/src/wire-push.ts:84 (push exists only if VAPID env is set; no runtime off).
- Toggles stop Telegram, Home Assistant, MCP children, vault watcher, web search and the native group (stop() before persist, tools flagged off first, so a call during a pending stop is rejected by checkEnabled and the final-guard live re-check). Not covered by any toggle: the scheduler tick, the reminder handler, the push channel, the job worker. Reminders can only produce notifications (no tool calls), so impact is nuisance, not an effect.
- Repro: disable every integration in /integrations; a due schedule still fires `reminder` jobs and notifications and push still sends.
- Quickest "stop everything" today: stop the container/process, or `auth-revoke-all` plus restart (documented in docs/remote-access-threat-model.md:23). There is no "pause all jobs/schedules" action; per-schedule pause exists.
- Fix: document the stop list in the threat model; consider a `schedules` pause-all and a push toggle.

### L1 (low) Log-redaction walk test never plants the Telegram or HA tokens

- apps/server/src/system/log-redaction.integration.test.ts:31-35 and :95-97 (ENV_SECRETS has only gateway, Brave, literals; VAPID is separate). `configSecrets` would find `botToken` and `homeAssistant.token` by name, but nothing sets TELEGRAM_BOT_TOKEN or HOMEASSISTANT_TOKEN, and the "planted" list (:210) omits them.
- Code is correct: `loggerOptionsFor` (start-server.ts:133-141) and `createConfiguredRedactor` (:158-176) both include gateway, Brave, VAPID private, HA, Telegram and redaction literals. The gap is test coverage only: removing the HA/Telegram line from either list would not fail a test via this walk (wire-home-assistant.test.ts imports loggerOptionsFor and may cover HA; Telegram unverified).
- Repro: delete `...telegramKey` in createConfiguredRedactor and run the suite; this test stays green.
- Fix: add both env vars (a valid-shaped Telegram token) to ENV_SECRETS and the planted list.

### L2 (low) Telegram callback MAC is 32 bits (8 hex), key derived from the bot token

- integrations/telegram/src/callback-data.ts:11,17-27 (MAC_HEX_CHARS = 8). Only an allowlisted private-chat user can send a callback (updates.ts:136-152), so forging needs the owner's own account; the MAC adds a binding to the stored hash. Residual: anyone who has the bot token can derive macKey, but then can already call the Bot API directly. Acceptable; noted because the MAC is the only argument-hash binding on this channel (the port's `decide` echoes the stored hash, wire-telegram.ts:257-261, so its equality check is vacuous, as its own comment says).
- Hash binding on Telegram is therefore "button was issued for this approval id + decision + stored hash". Since the stored hash is immutable (migration 0008 trigger) and single-use consume re-hashes at execute time, this holds.

### L3 (low) Pending approval for a disabled non-MCP tool stays decidable

- packages/agent-runtime/src/tool-execution/steps/final-guard.ts:98 checks live `enabled` BEFORE the consume at :116, so a disabled integration's tool can never execute from an approval (verified by reading; there is a security case on this path). But disabling a built-in integration (HA, Telegram tools, web search) does not revoke open approvals (only MCP removal does, via revokeApprovals at wire-mcp.ts:87 and start-server.ts:657). The user can still "approve" it in web or Telegram and the resumed run records `disabled`.
- Impact: confusing UX, no effect. If the integration is re-enabled before expiry the old approval is consumable (still bound to tool and hash, expires). Fix: revoke open approvals of an integration's tools in `applyEnabled` disable path (integration-registry.ts:453-476).

### L4 (low) Push subscriptions with NULL session_id survive backup session clearing

- apps/server/src/backup/snapshot.ts:6 clears only auth_sessions and auth_setup_token; push_subscriptions rows go through the FK cascade only if session_id is non-null (migration 0017). Rows hold endpoint + p256dh + auth secret. Whether a NULL session row can be created was not traced. Low because backups are 0600 and optionally AES-GCM encrypted.

### L5 (low, doc) Approval summaries show model/third-party text

- Telegram approval message (integrations/telegram/src/service.ts:~380-420) shows tool name (registry display name, via toPlainText + cap), redacted plain-text summary, and omits Approve when the summary is not fully shown (`canApproveHere`, wire-telegram.ts:250 `isSummaryFullyShown`). MCP tool names and HA friendly names can appear as text, never as markup; the model never reads this message. No finding beyond keeping `canApproveHere` strict for MCP and HA tools (not verified per tool).

## Checks that passed (evidence)

1. One pipeline. Side-effect inventory:
   - Native/MCP/HA/schedule/obsidian.create/memory.remember: all via the tool executor (resolve, parse, enabled, permissions, policy, final guard with live enabled + approval consume). HA call_service needs `homeassistant.control`, which no run holds (integrations/home-assistant/src/tools.ts:128).
   - Job handlers registered: reminder (wire-jobs.ts:148), push (wire-push.ts:84), telegram delivery (wire-telegram.ts:387). None calls a tool. `DENY_ALL_TOOLS` (wire-jobs.ts:33) is still the only JobToolCaller: `wireJobs` is called at start-server.ts:534 without `tools`, so jobs still get `job_tools_not_wired`.
   - Event dispatcher definitions are only HA and Telegram events (start-server.ts:625-628); handlers enqueue notifications/deliveries.
   - Telegram inbound text goes to `chat.sendMessage` (a normal run, so every tool still passes the pipeline); callbacks go to `decideApproval`.
   - Dashboard cancel/retry and schedule pause/resume (audited job.cancelled, job.retried, schedule.*), integration toggles and pin decisions (audited, fail-closed per ADR-0047) are user actions behind auth + CSRF, not model-reachable. The model-reachable schedule tools are medium risk with `schedule.write` per-call grant (approval required).
   - Push and notifications are outbound only, with idempotency guards.
2. Approval surfaces. The only callers of `decideApproval` are approval-routes.ts:71 (web, session actor) and wire-telegram.ts:272 (fixed actor "user", channel "telegram"). Both go through ApprovalService.decide (CAS, expiry, hash fixed in the row, channel stored in `decided_channel`, immutable by trigger 0021). Push and notifications link to the web UI and never decide. A decided or expired approval returns `stale` from either channel. Telegram only offers buttons for the bot's own conversation (service.ts:300-322) and checks owner user id + private chat + chat id == user id.
3. Public routes (register-auth.ts:64-71): `GET|HEAD /api/v1/health`, `GET|HEAD /api/v1/ready`, `GET /api/v1/auth/status`, `POST /api/v1/auth/pair` (404 when any session active). Plus the `/*` catch-all GET/HEAD for non-/api paths only (register-auth.ts:208-218, serve-web.ts), which serves index.html, assets/, icons/, three exact root PWA files, with a CSP; unknown /api paths 404 as JSON and are protected. Route enumeration test (unauthorized-client.security.test.ts:83-) probes every registered route with the integrations, tasks and system rigs and named lists for notifications, integrations, jobs. Push routes are covered by push.integration.test.ts:46-48 (401 without session), not by the enumeration list. Cookie POSTs need the CSRF header and Origin (register-auth.ts:229-233).
4. Secrets: see L1. Backup env export is an allowlist (backup/export-config.ts) with no keys, tokens or redaction literals; backup key is read from env at run time only; sessions and setup token are cleared in the copy and on restore. Notifications are built from ids only (notification-service.ts:222-245, reminder text never passed: start-server.ts:646-655). Dead-letter notice has ids and job type only. Push-job and telegram-delivery failures are not notified (loop guard, start-server.ts:635-643).
5. Untrusted data: schedule.list returns `messagePreview` capped and described as untrusted data in the tool description, and the executor frames all tool results as untrusted (ADR-0022). Notification bodies are ids/labels only. Telegram forwards are refused (updates.ts:91), text from Telegram becomes user input only from the allowlisted owner. HA text is sanitized (integrations/home-assistant/src/sanitize.ts). Not individually re-verified: web results and MCP output framing (covered by security cases in injection and mcp-trust suites, which pass).
6. Persistence: migrations 0001-0021 are files only, no down. 0021 audit CHECK list (event_type) lists all 24 types and equals AUDIT_EVENT_TYPES (domain/audit.ts:27-50) by manual comparison; resource_type list was not compared with the domain list; rows copied with `seq`, sqlite_sequence carried, append-only triggers recreated. Not run: the six hard-coded version lists and the "test links them" claim were not executed beyond the security suite.
7. Network/deploy: Containerfile.production runs `USER node`, HEALTHCHECK on /api/v1/ready; compose publishes 127.0.0.1:3000 only, `read_only`, `cap_drop: ALL`, `no-new-privileges`, no Docker socket, mem/pids limits, `ANTON_HOST=0.0.0.0` inside the container is gated by required auth + origins (config refuses otherwise, load-config.ts:549). Push: https only, no credentials, port check, host allowlist (FCM, Mozilla, Windows, Apple), `redirect: "manual"`, re-checked before each send (push-sender.ts:81-110). Telegram and Brave use `redirect: "error"`. HA URL: http/https/ws/wss only, no userinfo/query/path, clear text only for private hosts (config.ts:55-71). MCP child env is built from config only, nothing inherited (mcp/src/config.ts:242).
8. Disable: see M1. Per-integration disable stops runtime before persist and restores on failure (integration-registry.ts:429-490); MCP disable unregisters tools and revokes approvals.

## Could NOT verify

- No live unauthenticated probe of a fully wired production server (only read the enumeration test and ran the security suite). Push routes are not in the enumeration test's route list.
- Real Telegram, HA, MCP servers, real browser, Tailscale, container run (only read Containerfile/compose), Tauri shell, service worker behavior.
- Whether an HA/MCP/web.search per-tool summary is always "fully shown" (`isSummaryFullyShown`) so Telegram approve is correctly withheld.
- Full comparison of the six hard-coded version lists, resource_type CHECK vs domain list, and the migration test for 0011-0021 forward-only checksums.
- Whether push_subscriptions can hold NULL session_id (L4).
- Backup of Telegram/HA state: sync_cursors content was not inspected for secrets.
- Telegram DNS/egress restriction at the network level (only application-level fixed hosts).
