# P7-05 — Notification abstraction

**Phase:** 7 · **Depends on:** P7-04, P5-06 · **Size:** S

## Goal
One way to tell the user something, independent of channel, with rate limiting and de-duplication.

## Scope
- `Notifier` interface with channel adapters: in-app (an SSE stream for the web client, plus an unread list) first. Telegram (P7-07) and Web Push (P9-03) are added later through the same interface.
- Notification record: ID, kind (reminder, approval needed, job failed, integration error), title, short body, link, created, read.
- Rules: rate limit per kind, collapse repeated identical notifications, quiet hours (configurable).
- Bodies never contain secrets or large private content. Detail stays behind the link.
- API: list, mark read. Web UI: a bell with a list.

## Out of scope
Push and mobile channels.

## Design
- **Strategy** per channel behind a `NotificationChannel` interface. A fan-out `NotificationService` picks channels from user settings.

## Tasks
- [ ] Migration, service, in-app channel, rate limiter.
- [ ] Web bell and list.
- [ ] Tests: rate limit, collapse, quiet hours, channel failure does not lose the record.

## Acceptance criteria
- A fired reminder shows in the UI.
- A flood of identical errors produces one notification.

## Verification
Trigger a failing job repeatedly and check that the user sees one collapsed notification.

Spec refs: §13.6, §8.7.
