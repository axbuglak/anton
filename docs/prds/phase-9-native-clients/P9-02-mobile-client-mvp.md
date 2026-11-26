# P9-02 — Mobile client MVP

**Phase:** 9 · **Depends on:** P9-01 · **Size:** L

## Goal
A phone client on the same backend with chat, streaming and approvals. The exact stack comes from the P9-01 ADR.

## Scope
- App scaffold in `apps/mobile`, reusing `api-client`, `shared` types and, later, the `voice` reducer.
- Pairing with the server (QR code or setup token), bearer token in secure storage (keychain), session revocation handled.
- Screens: conversations list, chat with streaming, approval card, settings (server address, sign out).
- Offline and reconnect states. SSE handling that works with mobile backgrounding (reconnect with `Last-Event-ID`).
- Server address entry for the private network (Tailscale or similar, see P10-04). Self-signed or tailnet TLS is handled per the ADR.

## Out of scope
Push (P9-03), voice mode on mobile, attachments.

## Design
- Presentation only. All logic stays on the server. If the app needs something the API lacks, add it to the API, never to the app.

## Tasks
- [ ] Scaffold, navigation, auth and pairing.
- [ ] Chat and conversation screens, approval card.
- [ ] Component tests for the shared logic hooks. Manual device test plan.
- [ ] Verify that no provider credentials or secrets are present in the bundle.

## Acceptance criteria
- Chat and approvals work from a phone against the Mac backend.
- The same conversations appear on web and mobile.
- Revoking the session in the web UI locks out the phone.

## Verification
Manual on a real device over the private network.

Spec refs: §1.3, §15 Phase 9, FR-008.
