# P9-04 — macOS desktop shell

**Phase:** 9 · **Depends on:** P5-06, P8-06 (voice optional) · **Size:** M

## Goal
Package the web client as a macOS app with a few native conveniences. The spec names Tauri as a candidate, so confirm that in an ADR first.

## Scope
- ADR: Tauri versus Electron versus a plain installed PWA, based on size, microphone permissions, notification support, auto-start and security model. Verify the current state of each.
- The shell loads the existing web UI and points at the configured backend. The backend does not run inside the shell.
- Native extras, added one at a time: menu-bar item with quick input, a global shortcut to open or focus, native notifications, and the microphone permission prompt for voice.
- Native functionality sits behind a small bridge interface. The web app must still work in a normal browser (spec §4.2: do not assume all browser APIs exist in the shell).
- Code signing and notarization are documented as follow-up work if distribution beyond the user's own Mac is needed.

## Out of scope
Local file drag and drop to the backend, an embedded backend, auto-update infrastructure.

## Design
- **Facade**: a `DesktopBridge` interface with a no-op browser implementation. The UI calls the facade and never the native APIs directly.

## Tasks
- [ ] ADR and scaffold in `apps/desktop`.
- [ ] Menu-bar item, shortcut, notifications, microphone check.
- [ ] Verify there are no credentials in the app bundle, and that auth uses the pairing flow.

## Acceptance criteria
- The app runs against the local backend with the same data as the web client.
- Features degrade gracefully in the plain browser.
- The shortcut and menu-bar quick access work.

## Verification
Manual on the Mac, including a voice test if Phase 8 is done.

Spec refs: §1.3, §4.2, §15 Phase 9.
