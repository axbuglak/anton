# P7-07 — Telegram integration

**Phase:** 7 · **Depends on:** P7-04, P7-05, P7-06 · **Size:** L · **Blocked on user:** bot token, allowed chat ID

## Goal
Talk to Anton through a Telegram bot, restricted to the owner, using the same backend and conversation path as the web client.

## Scope
- Bot connection (long polling first, because no public URL is needed). Verify the current Bot API before building.
- Owner allowlist: only messages from configured user and chat IDs are processed. Everything else is dropped and audited.
- Inbound text becomes a message in a dedicated conversation, handled by the normal `sendMessage` use case (no second orchestration path). The final answer is sent back, with long messages split.
- Approvals: an approval request is delivered with inline buttons that carry only the approval ID. The decision goes through the same approval API path and hash check.
- Telegram `Notifier` channel for reminders and alerts.
- Update dedupe by `update_id`. Offset persisted in `sync_cursors`.
- Historical import is out of scope. The bot cannot read old private chats. If wanted, use a user-exported file in a later PRD (spec §8.7).

## Out of scope
Group chats, media and voice messages, webhooks.

## Design
- The integration is an **Adapter** between Telegram updates and application use cases. It holds no business logic.
- All Telegram content is external and untrusted, the same as any message.

## Tasks
- [ ] Client wrapper with a mocked-API test suite.
- [ ] Allowlist, dedupe, offset persistence.
- [ ] Inbound flow, outbound flow, approval buttons, notifier channel.
- [ ] Security tests: message from a non-owner, a replayed update, an approval callback for a changed or expired approval, a callback from a non-owner.

## Acceptance criteria
- The owner can chat and approve from Telegram. Others are ignored.
- A duplicate update does not produce a duplicate run.
- The integration can be disabled, and the bot goes quiet.

## Verification
Manual test with a real bot: chat, request an approval-requiring action, approve through the button, then message from a second account and confirm it is ignored.

Spec refs: §8.7, §13.5, FR-008, §15 Phase 7.
