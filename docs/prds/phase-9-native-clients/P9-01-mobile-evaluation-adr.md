# P9-01 — Mobile evaluation ADR

**Phase:** 9 · **Depends on:** P5-06, P2-08 · **Size:** S

## Goal
Decide how to build the mobile client, with evidence, before writing it. The spec calls React Native with Expo a candidate and not a commitment.

## Scope
- Compare for this project: React Native with Expo, a PWA of the existing web app, and a native iOS app. Criteria: reuse of `api-client`, `shared` and `voice` packages, push notifications (Web Push on iOS has constraints), microphone access, background behavior, secure token storage, distribution effort for a single user, and the maintenance burden.
- Build a one-day spike if needed: the PWA installed on the phone, tested over the private network for chat, streaming and microphone.
- Define the pairing flow for mobile on top of P5-06 (bearer token, stored in the platform keychain).
- Output: ADR with the decision and a list of the API changes needed, if any.

## Out of scope
Building the client (P9-02).

## Design
- The constraint is fixed: the client contains no orchestration logic and no provider credentials.

## Tasks
- [ ] Verify current Expo and iOS Web Push capabilities from official documentation.
- [ ] Spike and notes.
- [ ] ADR.

## Acceptance criteria
- A documented decision with trade-offs and the reuse plan.
- Any needed backend changes are listed as PRDs.

## Verification
Review the ADR with the user.

Spec refs: §4.2, §15 Phase 9, §17.2.
