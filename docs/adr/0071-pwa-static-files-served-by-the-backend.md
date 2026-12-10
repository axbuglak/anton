# ADR-0071: PWA static files served by the backend

- Status: Accepted
- Date: 2026-12-10

## Context

ADR-0060 serves only `index.html` and `assets/*`. The installable PWA (P9-02, ADR-0070) needs a service worker, its policy file, a web manifest and icons at stable, non-hashed URLs. The worker must sit at the root to control scope `/`.

## Decision

`serve-web` additionally serves, as GET-only public static files under the existing `/*` catch-all (no auth change, same as the shell):

- an exact-name allowlist at the root: `/sw.js`, `/sw-policy.js`, `/manifest.webmanifest`;
- files under `/icons/`, resolved by the same realpath-contained, extension-allowlisted logic as `assets/` (no directory listing, no traversal, no symlink escape, no `.map`).

Types: `text/javascript` for the two scripts, `application/manifest+json` for the manifest. All four kinds send `Cache-Control: no-cache` so a new worker applies on the next load, plus the same CSP and security headers. Other dotted paths still answer 404. The production image copies exactly these files and the `icons/` directory.

## Alternatives

- Hash the worker name: breaks the root scope and update model.
- Serve the whole `dist/`: rejected, it would expose maps and build output.

## Consequences

A new root file needs an allowlist entry and a Containerfile line. The files hold no data and carry no credentials.
