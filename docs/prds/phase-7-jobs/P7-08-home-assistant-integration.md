# P7-08 — Home Assistant integration

**Phase:** 7 · **Depends on:** P7-04, P7-06, P5-04 · **Size:** L · **Blocked on user:** HA URL, long-lived token, list of allowed entities

## Goal
Read selected Home Assistant state and perform selected actions, with Home Assistant's own authorization and Anton's policy both in force.

## Scope
- WebSocket client for the supported HA API (verify the current documentation first): authenticate, subscribe to state changes for allowed entities, call services. Reconnect with backoff.
- Entity allowlist and per-entity action allowlist in config. Everything else is invisible to the model.
- Tools: `homeassistant.get_state` (low risk, `homeassistant.read`) and `homeassistant.call_service` (permission `homeassistant.control`). Risk is set per action: lights and scenes medium, locks, doors, alarms and garage high with approval always required.
- State-change events go through the dispatcher (P7-04), deduplicated, and can trigger notifications or user-defined rules. There is no autonomous action from events in this PRD.
- Health check and a degraded-mode message when HA is unreachable.

## Out of scope
Voice pipeline integration, automations authored by the model, discovery of all entities.

## Design
- **Adapter** around the HA protocol. The policy engine gets the entity and the service as arguments, so rules can be argument-aware (spec §9.4: "unlock door" is high).
- State text from HA (names, attributes) is external data and gets framed as untrusted.

## Tasks
- [ ] Client with a mocked-server test suite.
- [ ] Allowlist config, tools, policy rules.
- [ ] Event subscription and dedupe.
- [ ] Security tests: a disallowed entity, a disallowed service, a high-risk action without approval, an injection in an entity name.

## Acceptance criteria
- Only allowlisted entities can be read or controlled.
- High-risk actions always require approval.
- A lost connection recovers on its own and is visible in health.

## Verification
Manual: read a sensor, switch a light, try a lock (expect an approval card), try a non-allowlisted entity (expect a rejection).

Spec refs: §8.7, §9.4, §15 Phase 7.
