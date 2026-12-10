# ADR-0072: Desktop shell security configuration

- Status: Accepted
- Date: 2026-12-10

## Context

ADR-0070 chose a thin Tauri 2 shell that loads the server origin. This ADR records only how that shell is locked down and which native capabilities it has. Voice and microphone work are skipped by user decision and are not part of this PRD. Nothing here was compiled or run: no Rust toolchain exists in the build environment, and every Tauri API detail is from memory and marked "needs re-verification on the Mac" in `docs/desktop-client.md`.

## Decision

1. **Same origin, no credentials.** The window opens `serverOrigin` from `apps/desktop/desktop.config.json` (default `http://127.0.0.1:3000`, a remote `https://` tailnet origin is allowed). The value is compiled in, so a page cannot choose it. The shell stores no session, token or key. Pairing uses the setup-token screen inside the webview and the `__Host-` cookie, so the P5-06 CSRF, Origin and revocation rules apply unchanged. Sign out and revoke work as in a browser.
2. **A narrow IPC surface.** The webview gets three app commands only: `open_or_focus`, `notify`, `set_badge`, declared in `build.rs` and granted by one capability file scoped through `remote.urls` to the configured origin. No filesystem, shell, http, opener, process or dialog plugin is in `Cargo.toml` or granted. The notification and global shortcut plugins are used from Rust only, and the webview gets no permission for either plugin API.
3. **No global Tauri object.** `withGlobalTauri` is false. A small initialization script (`src-tauri/src/bridge.js`) defines a frozen `window.__ANTON_DESKTOP__` with the three calls. `apps/web` detects that object and imports no `@tauri-apps/*` package (a test enforces it). No JS dependency is added anywhere.
4. **Navigation restriction.** The window is built in Rust with `on_navigation`: same-origin navigation is allowed, any other `http(s)` URL opens in the default browser and the navigation is cancelled, other schemes are dropped.
5. **CSP** is set for the bundled placeholder page only (`default-src 'self'`, no eval, `object-src 'none'`). The remote page keeps the CSP the server sends (ADR-0060).
6. **Native extras:** tray item with Open, Quick input and Quit; a global shortcut (default `CommandOrControl+Shift+Space`) that shows the window and dispatches a DOM event the UI answers by focusing the message box; native notifications (plain text, capped; callers pass labels or ids only); a Dock badge count.
7. Signing and notarization, auto-start and auto-update stay follow-up work.

8. **Rust is the enforcement, the JS object is a convenience.** The webview keeps `__TAURI_INTERNALS__`, so any script on the configured origin can invoke the three commands directly and skip the frozen `__ANTON_DESKTOP__` object. The limits therefore live in Rust (`src-tauri/src/guard.rs`): control and bidi characters stripped, title 80 and body 200 characters, at most 5 notifications per minute (excess dropped silently), badge clamped. A TS mirror test and `#[cfg(test)]` Rust tests cover the same cases (the Rust tests were not run).
9. **Scripted navigation and windows.** `on_navigation` cannot see user gestures, so external opens are throttled (1 per 2 seconds, 6 per minute, refusals counted in a log line only, no URL logged). `on_new_window` denies `window.open` and `target=_blank` and uses the same throttled opener. The `on_new_window` API is recalled, not verified.
10. **Loopback port squatting.** On a loopback `http://` origin another local process could listen on the port and receive the IPC capability. The window therefore starts on the bundled placeholder (no capability) and navigates to the origin only after a `GET /api/v1/health` returns the fixed Anton shape (`status ok`, `uptimeSeconds`). This is a weak check (a squatter can copy the shape) and is only a mitigation. Residual risk is documented. For anything beyond loopback use the https Tailscale origin, where the certificate authenticates the host, and no health check is made.
11. Minimum crate versions are pinned in `Cargo.toml` from memory, and `Cargo.lock` must be committed after the first build on the Mac.

## Alternatives

- `dangerousRemoteDomainIpcAccess`: it is the older, broader mechanism. A capability with `remote.urls` is narrower and per command.
- Use `@tauri-apps/api` in `apps/web`: couples the web build to Tauri and adds a dependency. Rejected for a frozen injected object.
- Bundle the UI and add a Keychain bearer token: rejected in ADR-0070.

## Consequences

- Anyone who can run script on the Anton origin can call the three commands, which can show a notification and focus the window. That is the accepted exposure, and it is why the surface is that small and text is capped.
- The `remote.urls` entry in the capability file duplicates `serverOrigin`. A test keeps them equal, and changing the origin means editing both and rebuilding.
- A plain `http://` remote origin is not accepted by the config test: remote origins must be `https`.
