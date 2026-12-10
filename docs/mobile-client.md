# Mobile client (P9-02)

The phone client is the installable PWA built from `apps/web` ([ADR-0070](adr/0070-mobile-and-macos-client-stack.md)). There is no `apps/mobile`. The client is presentation only: no credentials, no model access, no orchestration. It uses the P5-06 session flow unchanged (setup token pairing, `__Host-` cookie, CSRF header plus Origin check, revocation, lockout; [ADR-0042](adr/0042-client-auth-and-sessions.md)).

**Status: nothing here was run on a device.** Everything in "What was built" is verified with jsdom, unit tests and a production build only. Every statement about iOS behavior is a hypothesis to check, marked pending below.

## What was built

| Piece                        | Where                                                                     | Notes                                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Web app manifest             | `apps/web/public/manifest.webmanifest`                                    | standalone, scope `/`, three generated placeholder icons (any 192 and 512, maskable 512).                                                    |
| Icons                        | `apps/web/public/icons/`, `infrastructure/scripts/generate-pwa-icons.mjs` | Flat placeholders, about 6 KB in total. Replace with real art later.                                                                         |
| Page metadata                | `apps/web/index.html`                                                     | manifest link, apple-touch-icon, `viewport-fit=cover`, theme color, apple web-app meta tags.                                                 |
| Service worker               | `apps/web/public/sw.js`, rules in `public/sw-policy.js`                   | Caches the static shell only (see below). Registered in production builds only, in a secure context.                                         |
| Offline and reconnect banner | `apps/web/src/pwa/OfflineBanner.tsx`                                      | Plain text. Driven by `navigator.onLine` plus the existing health probe (`connection-monitor`).                                              |
| Install hint                 | `apps/web/src/pwa/InstallHint.tsx`                                        | iOS Safari: "Share, Add to Home Screen". Chromium: a real install button. Dismissal in `localStorage` (a convenience only).                  |
| Mobile layout                | `apps/web/src/styles/mobile.css`, `AppShell` banner slot                  | Safe-area insets, `100dvh`, 16 px inputs (no iOS focus zoom), 44 px touch targets for header links and buttons, full-width approval buttons. |

### Service worker cache policy

The rules are one pure file, `sw-policy.js`, unit-tested by loading the exact shipped file.

- Only `GET` requests to the same origin can be answered. Everything else is not touched by the worker (no `respondWith`), so it reaches the network as if there were no worker.
- Never answered: any path under `/api`, any request that accepts `text/event-stream`, any request with an `Authorization` or `Range` header.
- Answered: navigations (network first, falling back to the cached shell `/` only when the network fails) and static files under `/assets/`, `/icons/`, plus the manifest (cache first).
- Stored only if the response is a plain `200`, same-origin (`basic`), not redirected, and without `no-store` or `private`. A navigation is stored only as `text/html`.
- The precache requests use `credentials: "omit"`. The shell HTML is the same for everyone and carries no data. Conversations, approvals and every API response are never cached, so a revoked session cannot read anything from the cache.
- At most 80 entries. Older `anton-shell-*` caches are deleted on activate. To ship a new worker policy, bump `CACHE_NAME`.

Offline, the installed app opens the shell, the connection probe fails and the banner says so. No conversation content is available offline by design.

### Reconnect behavior

Run streams already resume by themselves through `Last-Event-ID` replay in `packages/api-client` and the `reconnecting` state of `use-run` (P2-07, ADR-0018). No change was needed there. The banner covers the device being offline and the server being unreachable. The health probe also fires on `visibilitychange` and `online`, so returning to the app re-checks at once.

## Server prerequisites

Phone use needs HTTPS: service workers and `__Host-` cookies need a secure context. The recipe (`tailscale serve`, `ANTON_COOKIE_SECURE=true`, an explicit `ANTON_ALLOWED_ORIGINS`) belongs to P10-04. The built UI is not served by the backend yet (P10-01), so a real device test also needs that or a static host in front of the same origin as `/api`.

## Spike notes: claims to verify (all pending)

None of these was checked here. Re-read Apple's current documentation first, then test on a device, and write the result in the table at the end.

1. **Install on iOS.** Safari: Share, Add to Home Screen. Whether the manifest icons or the apple-touch-icon is used, and whether the standalone display and status bar look right, are unverified.
2. **Separate storage.** The assumption (ADR-0070) is that an installed iOS web app keeps its own storage, so the session must be paired again inside the installed app. Unverified. The install hint says so, so check that the text is true.
3. **Cookie persistence.** Does the `__Host-` session cookie survive closing the app, a phone restart and days of no use? Does iOS evict website data for an installed app that is not opened for a long time? Unverified.
4. **SSE after suspend.** When the app returns from the background during a streaming answer, does the replay resume without a visible gap or duplicate text? What is the longest background time that still resumes? Unverified.
5. **Service worker on iOS.** Does registration succeed on the tailnet certificate, does the offline shell open, and does an update (new `CACHE_NAME`) apply? Unverified.
6. **Web Push.** Added in P9-03 (see "Push notifications" below). Whether iOS delivers it only to an installed app, and the permission rules, must be re-verified on a device. Nothing was assumed here.
7. **Revocation.** Revoking the phone session from the web UI Sessions page must lock the phone out within one request and end its open stream.

## Manual device test plan

Prerequisites: backend on the Mac with `ANTON_AUTH_MODE=required`, HTTPS over Tailscale, `ANTON_COOKIE_SECURE=true`, `ANTON_ALLOWED_ORIGINS` set to the HTTPS origin, the built web app served on that origin, a fresh setup token.

1. Open the origin in Safari on the iPhone. Confirm the page loads and the layout fits (no horizontal scroll, header links wrap, 44 px targets).
2. Confirm the install hint shows. Add to Home Screen. Open the installed app. The hint must not show again.
3. Pair inside the installed app with the setup token. Confirm chat works. Confirm the token is not in the URL or storage.
4. Send a message and watch it stream. Switch to another app for 10 s mid-answer and return. Repeat for 60 s and 5 min. Record whether the answer resumes cleanly.
5. Trigger a tool that needs approval (see the README live checklist). Approve and reject from the phone. Confirm the card buttons are easy to hit.
6. Turn on airplane mode. Confirm the banner says offline, and that the app shell still opens after a force close. Turn it off and confirm the banner clears and chat works.
7. Stop the backend. Confirm "Cannot reach your Anton server" appears and clears after restart.
8. Close the app, restart the phone, wait a day, open it. Record whether the session persisted.
9. Revoke the phone session from the Mac web UI. Confirm the phone is signed out on its next request.
10. Open DevTools on the Mac against the phone (Safari Web Inspector). Application: confirm the cache holds only `/`, `/assets/*`, `/icons/*`, the manifest, and no `/api` entry.
11. On a desktop Chromium: confirm the install prompt button works and Lighthouse reports the PWA as installable.

| Check   | Result  | Date | iOS version |
| ------- | ------- | ---- | ----------- |
| 1 to 11 | not run |      |             |

## Push notifications (P9-03)

[ADR-0055](adr/0055-web-push-notifications.md). Web Push with VAPID, sent by the server through the job queue. **Nothing here was run against a real push service or a phone.**

### Turn it on

1. `pnpm push:vapid` prints three lines to the terminal (it writes no file). Paste them into your private `.env` and set `ANTON_PUSH_VAPID_SUBJECT` to a `mailto:` address or an `https://` URL you control. Never commit them. Push stays off unless all three are set.
2. Restart the server. In the web app open the bell, then "Enable push on this device". The browser asks for permission only after that click.
3. Optional: `ANTON_PUSH_ENDPOINT_ALLOWLIST` replaces the default list of push service hosts (`fcm.googleapis.com`, `updates.push.services.mozilla.com`, `*.notify.windows.com`, `web.push.apple.com`). The server POSTs to the address a device registers, so the list is the SSRF boundary. Add a host only for a push service you trust.

### What a push contains

Only a kind (reminder, approval needed, job failed, integration problem), an opaque notification id and a fixed generic phrase. Never a note, a message, tool arguments, an approval summary or a reminder's text. Tapping it opens the app (`/approvals` for an approval, `/` otherwise). Approving always happens inside the signed-in app. Quiet hours (`ANTON_NOTIFY_QUIET_HOURS`) hold pushes back; the bell still shows them.

### Devices and sign out

A device belongs to the session that registered it. Signing out, revoking the session on the Sessions page, `pnpm auth:revoke-all` or an expired session ends it. A push service that answers 404 or 410 also removes it. At most 10 devices.

### iPhone and iPad

Web Push on iOS works only for an app added to the Home Screen (Share, Add to Home Screen) and opened from there, and the app must be paired again inside it. In Safari the control says so instead of offering the button. This is the documented assumption and is unverified here.

### Pending device checks

| Check                          | Result  |
| ------------------------------ | ------- |
| Chrome desktop receives a push | not run |
| Android Chrome, app closed     | not run |
| iOS installed app, app closed  | not run |
| Tap opens `/approvals`         | not run |
| Sign out stops pushes          | not run |
| 410 from the push service      | not run |

## Not done here

Voice, attachments, real icon art, offline reading of conversations (deliberately excluded to keep authenticated data out of caches), a native wrapper (Capacitor is only the pre-decided fallback in ADR-0070).
