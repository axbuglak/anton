# P9-03 — Push notifications

**Phase:** 9 · **Depends on:** P9-02, P7-05 · **Size:** M

## Goal
Deliver approvals, reminders and alerts to the phone and the browser as push notifications through the notification abstraction.

## Scope
- Device registration endpoint: store push subscriptions or tokens per session, with revoke on logout.
- A `PushChannel` for the `Notifier` (P7-05): Web Push (VAPID) for browsers, and the mobile push service chosen in the ADR.
- Payloads are minimal. A title and a generic body, plus an ID. Details are fetched after opening, and private content is never in the push payload.
- Tapping an approval notification opens the approval card. Approving still requires the authenticated app.
- Rate limits, quiet hours and collapsing (already in P7-05) apply.
- Delivery failures: remove dead subscriptions, retry transient errors through the job queue.

## Out of scope
Rich notifications, actions that approve directly from the notification.

## Design
- **Strategy**: push is one more channel. No new notification logic.
- VAPID keys and push credentials come from env or a secret store, never from the repo.

## Tasks
- [ ] Registration API and storage.
- [ ] Push channel and the job-backed delivery.
- [ ] Tests with a mocked push service: dead subscription cleanup, payload contains no private content, revoke removes the device.

## Acceptance criteria
- An approval request reaches the phone while the app is closed.
- No private content in payloads (tested).
- Signing out stops notifications to that device.

## Verification
Manual: trigger an approval-requiring action with the app in the background.

Spec refs: §1.3, §13.6, §15 Phase 9.
