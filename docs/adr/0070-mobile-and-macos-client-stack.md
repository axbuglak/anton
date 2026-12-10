# ADR-0070: Mobile and macOS client stack

- Status: Accepted
- Date: 2026-12-10

## Context

P9-01 asks how to build the phone client, and P9-04 asks for the macOS shell choice to be confirmed in an ADR first. Both clients are presentation only (spec 1.3): no model access, no provider credentials, no orchestration, auth through the P5-06 sessions (ADR-0042). The user case is one person with an iPhone-class phone and a Mac, reaching the Mac or Linux backend over Tailscale. Voice is out of scope for Phase 9 by user decision, so microphone access plays no part in this choice.

Facts from the repo that drive the choice:

- `apps/web` (React, Vite) already has chat, streaming, history, approvals, memory and audit views, all on `packages/api-client` (ADR-0017). The client takes an injected `fetch`, uses relative URLs and `Last-Event-ID` replay, and sends the `X-Anton-Client` CSRF header.
- Web sessions use a `__Host-` cookie with CSRF header plus Origin check. Bearer sessions exist (`POST /auth/sessions`, kind `bearer`) but only a web session can mint or revoke them, and revoking a session destroys its open SSE streams (ADR-0042).
- TLS is the deployer's job. A non-loopback `http://` origin is refused unless explicitly overridden. `tailscale serve` gives a valid certificate and fits `ANTON_COOKIE_SECURE=true`.
- Builds and device behavior (iOS install, push delivery, Keychain, WKWebView, signing) cannot be verified in this environment. The decision therefore favours the option with the most shared TypeScript and the least native surface.

Platform capabilities named below (iOS Web Push, Expo, Tauri 2 plugins) are from knowledge that must be re-verified against current official documentation in the P9-02 spike, before any code depends on them. Nothing here was tested on a device.

## Decision

1. **Mobile: an installable PWA built from `apps/web`, not a new app.** The iPhone adds the site to the home screen from Safari over `tailscale serve` HTTPS. P9-02 becomes "make `apps/web` a good phone client": a web manifest, a mobile layout pass, safe-area handling, offline and reconnect states, and a service worker that caches only the static shell and never API responses or SSE. Authentication is the existing web session (cookie) paired inside the installed app, since an installed iOS web app keeps its own storage and must be paired there. Revocation, CSRF, Origin and lockout behavior are inherited unchanged.
2. **Push: standard Web Push (VAPID) for phone and browser.** One `PushChannel` serves both (P9-03). iOS delivers Web Push only to a home-screen installed app, on a recent iOS release, and only after a user gesture grants permission (verify in the spike). No APNs, no Expo push service, no third-party push relay holding message content.
3. **Escape hatch, decided in advance: Capacitor** wrapping the same built web app, used only if the PWA spike fails a hard requirement (push delivery, session persistence after the app is evicted, SSE resume after backgrounding that the client cannot absorb). Capacitor keeps the UI shared, and would add a Keychain plugin for a bearer token and native APNs. It is not built now, and no dependency is added now.
4. **macOS: a thin Tauri 2 shell** (P9-04) that opens the configured server origin in a WKWebView window. It adds only a menu-bar item with quick input, a global shortcut, native notifications and window and auto-start conveniences, behind a `DesktopBridge` interface with a no-op browser implementation. Because the shell loads the server's own origin, it is same-origin: the existing cookie session, CSRF and Origin policy work unchanged, no bearer token or Keychain code is needed, and no allowlist entry is added. The shell bundles no UI and no secrets, and the backend never runs inside it. An installed PWA (Safari "Add to Dock") is the zero-build interim and the fallback if the Tauri build is not wanted.
5. **No native mobile app** (SwiftUI or React Native) in Phase 9.

### Pairing on mobile

The user opens the tailnet HTTPS URL in Safari, adds it to the home screen, opens the installed app and enters the one-time setup token there (the existing pairing screen). Reading the token from a QR code is an optional later convenience that only prefills the same field. The token is never stored. A lost phone is revoked from the Sessions page or by `pnpm auth:revoke-all`.

### Push payload rule (applies to P9-03)

A push goes through a third-party push service (Apple, Google, Mozilla), so its content is treated as public. The payload holds a fixed title and generic body chosen from a closed set of kinds (for example "Approval needed", "Reminder"), plus an opaque id of the approval or reminder, and nothing derived from a message, note, tool argument, memory, email or web text. The app fetches details after opening, through the authenticated API. Notification actions never approve. Subscriptions are stored per session, removed on revoke or logout, and removed when the push service reports them gone. VAPID keys come from the environment or a secret store. The payload builder takes a kind and an id only, so a test can assert by construction that no free text can enter it.

### API and client changes this implies (to become PRDs, none built here)

- `apps/server`: device registration (`POST/DELETE /api/v1/push/subscriptions`, tied to the session), and serving the web manifest and service worker with correct headers. Both belong to P9-03 and P9-02.
- `api-client`: no change is required for the cookie flow. If the Capacitor fallback is ever used, a bearer-token option is needed (the injected `fetch` already allows wrapping it, but a first-class `getAuthHeader` hook would be cleaner). Not needed now.
- Check that the SSE reconnect with `Last-Event-ID` and the idle timer survive an iOS suspend and resume. Any server-side gap goes into the API, never the client.

## Alternatives

- **React Native with Expo.** Rejected for now. It cannot reuse `apps/web` components (React DOM versus native views), so chat, markdown rendering, approvals and tool activity would be written twice. Only `api-client` and `shared` are reusable. It needs a native build chain, an Apple developer account for lasting installs (free signing expires within days), EAS or Xcode builds, and an SDK upgrade treadmill, none of which can be verified here. Its real advantages (Keychain, APNs, background tasks) are not needed for chat and approvals. It stays a candidate if the PWA and Capacitor routes both fail.
- **Capacitor as the primary choice.** Rejected as the first step. It reuses the UI, but adds an Xcode project, signing and a plugin set before the PWA has been shown to be insufficient. Kept as the pre-agreed fallback.
- **Native iOS (SwiftUI).** Rejected. Zero reuse of TypeScript, the UI would be rewritten, and nothing is testable in CI here.
- **Electron for macOS.** Rejected. It ships a full Chromium and Node (large bundle, a larger attack surface, frequent security updates) for a window that only loads a URL. The extra it offers over Tauri (a Chromium-identical engine) is not needed.
- **Plain installed PWA only for macOS.** Viable and the interim, but it has no menu-bar item and no global shortcut, which P9-04 requires.
- **Bearer token in a Keychain for the Tauri shell.** Rejected for now: it is only needed if the shell served its own local assets (a different origin). Loading the server origin avoids new credential storage entirely.

## Consequences

- Most of Phase 9 is shared TypeScript in `apps/web`, testable with jsdom and Vitest here. There is no `apps/mobile`; P9-02 changes scope accordingly (the PRD text is updated by the maintainer, not in this ADR's task).
- The cost is platform dependence on iOS PWA behavior (push only when installed, storage eviction rules, no background sync). These are accepted for a single-user, always-reachable server, and are exactly what the spike checks.
- Tailscale HTTPS (`tailscale serve`, with `ANTON_COOKIE_SECURE=true` and an explicit `ANTON_ALLOWED_ORIGINS`) becomes a hard prerequisite for phone use and push. P10-04 must document it.
- The Tauri shell needs a Rust toolchain on the Mac. Signing and notarization stay follow-up work.

### What can be tested here versus what stays a user device check

| PRD                         | Testable here (CI, jsdom, mocks)                                                                                                                                                                                                                     | Pending user device check                                                                                                                                                                                |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P9-02 PWA and mobile layout | Manifest content, service worker cache rules (no API or SSE cached) as pure logic, responsive components, offline and reconnect state machine, reconnect with `Last-Event-ID` through the existing fake-server tests, no secrets in the built bundle | Add to Home Screen on a real iPhone, pairing inside the installed app, streaming after backgrounding, session persistence, revoke locking out the phone, tailnet HTTPS                                   |
| P9-03 Push                  | Registration API and storage, per-session revoke, payload builder (closed kinds, id only, no free text), dead-subscription cleanup and job retries with a mocked push service, VAPID from env only                                                   | Permission prompt, real delivery to an installed iPhone and a desktop browser with the app closed, tap opens the approval card                                                                           |
| P9-04 macOS shell           | `DesktopBridge` interface, no-op browser implementation and the UI degrading in a plain browser, config and URL validation, a check that the bundle holds no credentials                                                                             | The Tauri build itself, menu-bar item, global shortcut, native notifications, auto-start, and running against the local backend. Whether the Rust build runs in a given environment must not be assumed. |

P9-01 itself was documentation only. No spike was run, so the iOS and Tauri capability claims above are unverified.

## Ownership for the follow-up PRDs

- **P9-02 owns:** the manifest, service worker (static shell only), mobile layout, offline and reconnect UX, the spike notes (iOS install, session persistence, SSE resume after suspend) and the manual device plan. It must re-verify current iOS Web Push and PWA storage behavior from Apple's documentation first.
- **P9-03 owns:** registration API, `PushChannel`, the closed-kind payload builder and its tests, VAPID key handling.
- **P9-04 owns:** `apps/desktop` (Tauri 2), `DesktopBridge` and its no-op, the one-at-a-time native extras, and confirming that the shell loads the server origin (no bundled UI, no stored credentials).
- **P10-04 owns:** documenting `tailscale serve` HTTPS and the matching `ANTON_COOKIE_SECURE` and `ANTON_ALLOWED_ORIGINS` settings.
