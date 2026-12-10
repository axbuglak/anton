# macOS desktop client (P9-04)

Decisions: [ADR-0070](adr/0070-mobile-and-macos-client-stack.md) (a thin Tauri 2 shell) and [ADR-0072](adr/0072-desktop-shell-security-configuration.md) (security configuration). Auth: [ADR-0042](adr/0042-client-auth-and-sessions.md). Voice and microphone are out of scope by user decision.

**Status: nothing here was compiled or run.** The environment had no Rust toolchain. The bridge adapter and the static configuration checks are unit-tested. The Rust code, `tauri.conf.json` and the capability file are written from memory of Tauri 2 and must be re-verified on the Mac. Every item tagged **needs re-verification on the Mac** below is such a claim.

## Shape

The window loads the Anton server origin (`apps/desktop/desktop.config.json`, `serverOrigin`, default `http://127.0.0.1:3000`, a remote `https://<host>.<tailnet>.ts.net` is allowed, see [remote-access.md](remote-access.md)). The backend does not run in the shell and no UI is bundled, only a placeholder page. The shell holds no session or token. You pair inside the window with the one-time setup token, exactly like a browser, and the same data is shown as in the web client. The UI must be served by the backend (P10-01).

## Bridge in the web UI

`apps/web/src/desktop/desktop-bridge.ts` defines `DesktopBridge`: `isAvailable`, `openOrFocus`, `notify(title, body)`, `setBadge(count)`, `onQuickInput(listener)`. In a plain browser `resolveDesktopBridge` returns a no-op, so every call resolves `false` and nothing breaks. Inside the shell it finds the frozen `window.__ANTON_DESKTOP__` injected by `src-tauri/src/bridge.js`. `useDesktopBridge()` and `useDesktopQuickInput()` are the React hooks. `DesktopQuickInputFocus`, mounted once in `main.tsx`, focuses the message box on quick input.

Notification rule: callers pass fixed labels or ids, never message, note, tool or web text. The adapter strips control and bidi characters, collapses whitespace and caps title (80) and body (200) as a second line of defence.

## Capabilities and security

- Three commands only (`open_or_focus`, `notify`, `set_badge`), granted by `src-tauri/capabilities/remote-server.json` to the configured origin only. No fs, shell, http, opener, process or dialog plugin. `withGlobalTauri` is false.
- `on_navigation` keeps the window on the configured origin. Other links open in the default browser.
- No credentials in the bundle: tests check config keys and values and that `apps/web` imports no Tauri package.
- Quick input: tray item (Open Anton, Quick input, Quit) and a global shortcut `CommandOrControl+Shift+Space`. Both show the window and dispatch the DOM event `anton:desktop:quick-input`.
- Changing the server origin means editing `desktop.config.json` and the `remote.urls` entry in the capability file, then rebuilding. A test keeps them equal.

## Enforcement and residual risks

- **The `__ANTON_DESKTOP__` object is a convenience, not a barrier.** `__TAURI_INTERNALS__` stays on the page, so a script on the configured origin can call the commands directly. The real limits are in `src-tauri/src/guard.rs` (sanitised, capped notification text, 5 notifications per minute dropped silently, badge clamp). Rust unit tests exist there but were not run. A TS test mirrors the same cases.
- **Scripted navigation.** External opens are throttled (1 per 2 s, 6 per minute, a counter line in the log, no URL). `on_new_window` denies `window.open` and `target=_blank` and routes http(s) to the same opener (API unverified).
- **Loopback port squatting.** Another local process could take the port. The window starts on the capability-free placeholder and navigates only after the fixed Anton health response. A process that copies that shape still passes, so treat this as a mitigation. Prefer the https Tailscale origin for anything but local development.
- Cargo minimum versions are recalled. Commit `Cargo.lock` after the first Mac build.

## Build (on the Mac)

Needs Rust and Xcode command line tools. Not done here.

```bash
cd apps/desktop/src-tauri && cargo check
# with the Tauri CLI (cargo install tauri-cli --version "^2"):
cd apps/desktop && cargo tauri dev     # window on the configured origin, start the backend first
cd apps/desktop && cargo tauri build   # a .app under src-tauri/target/release/bundle/macos
```

`apps/desktop/package.json` has no Tauri JS dependency, so the CLI is the Cargo one. Placeholder icon: `src-tauri/icons/icon.png` is a copy of the PWA placeholder, replace it (Tauri may need more icon sizes: **needs re-verification on the Mac**).

## Needs re-verification on the Mac

- The capability file format: `remote.urls`, `permissions: ["allow-<command>"]` for app commands declared through `AppManifest::commands` in `build.rs`, and the `$schema` path.
- Whether `tauri.conf.json` accepts `"windows": []` and a window built in `setup` with `WebviewWindowBuilder`.
- `on_navigation` and `initialization_script` on `WebviewWindowBuilder`, and that the initialization script runs on remote origins.
- `window.__TAURI_INTERNALS__.invoke` as the injected entry point, and whether remote pages get it with `withGlobalTauri` false.
- `set_badge_count` on `WebviewWindow` (macOS Dock), tray `show_menu_on_left_click`, `TrayIconEvent::Click` fields.
- `tauri-plugin-global-shortcut` handler and `register` signatures, and the notification plugin's `builder().show()`. macOS may need a notification permission request.
- Whether the `core:` default permissions are implicitly added to remote windows, and the minimum macOS version.
- Whether `frontendDist` pointing at a placeholder satisfies the build when the window is external.

## Follow-up (not done)

Code signing and notarization (needed to give the app to another Mac), auto-start at login, auto-update, real icons, and Windows or Linux builds. Not planned: bundled UI, an embedded backend, local file drag and drop, a Keychain token.
