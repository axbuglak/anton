---
type: Requirement
title: Approval integrity
description: "An approval authorizes exactly one tool call with exact arguments, once, before it expires."
tags: [approval, hash, policy]
generated: { by: claude-code/sonnet-5-5, at: "2026-11-26T23:05:22Z" }
status: stable
---

An approval binds run ID, tool ID, the SHA-256 of canonical JSON arguments, a human-readable summary generated from tool metadata, creation and expiry times, status and the deciding actor (taken from the session).

## At execution
Recompute the hash and require: status approved, not expired, not revoked, not consumed, tool still enabled with its permissions. Consume it in the same transaction that starts the execution. Reject changed arguments. Status changes use compare-and-swap so concurrent approve or consume races have one winner.

## UI
The approval card shows server-provided summary and exact arguments. The approve call may echo the hash and a mismatch is rejected. There is no approve-all and no remember-my-choice.
