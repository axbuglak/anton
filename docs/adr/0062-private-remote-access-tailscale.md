# ADR-0062: Private remote access through Tailscale and `tailscale serve`

- Status: Proposed (the user must confirm the network choice, the spec leaves it open)
- Date: 2026-12-10

## Context

P10-04 reaches Anton from a phone and a laptop with no public exposure. The installed PWA needs HTTPS (a Secure `__Host-` cookie, a service worker, ADR-0070). The server already refuses a non-loopback bind unless `ANTON_AUTH_MODE=required` and an explicit `ANTON_ALLOWED_ORIGINS` list exist (ADR-0042), and does not terminate TLS. The production Compose file publishes the container only on the host's `127.0.0.1` (ADR-0060).

## Decision

- Use Tailscale. `tailscale serve --bg --https=443 http://127.0.0.1:3000` terminates TLS with the tailnet certificate on the host and proxies to the loopback-published port. The container port stays loopback-only. Only tailnet devices can reach the HTTPS name.
- Configuration, no auth code change: `ANTON_AUTH_MODE=required`, `ANTON_ALLOWED_ORIGINS=https://<host>.<tailnet>.ts.net`, `ANTON_COOKIE_SECURE=true`. `tailscale funnel` (public) is never used.
- A script, `infrastructure/scripts/verify-exposure.mjs`, checks from another device that only the HTTPS front answers, and the real scan is a user check (`docs/live-checks.md`).
- Tests: remote Host and Origin cases in the security suite, and the existing config refusals.
- The user confirms Tailscale before it is relied on. Until then this ADR is Proposed.

## Alternatives

- **Raw WireGuard**: equally private, but no managed certificates or name, so HTTPS for the PWA needs a separate CA or proxy and manual key management per device.
- **Cloudflare Tunnel or any public reverse proxy**: rejected, it puts the app on a public name and relies on an outside party in the auth path. The PRD forbids public exposure.
- **Port forwarding with a public certificate**: rejected, public exposure.
- **Bind to the tailnet address and serve plain http**: rejected, the Secure cookie and the PWA need HTTPS.

## Consequences

- Reaching Anton needs a device on the tailnet. Losing the tailnet account is losing the network boundary, so the session auth stays on (defence in depth).
- Tailscale becomes a trusted component for transport. Its coordination service sees metadata, not content, since TLS terminates on the host.
- A device off the tailnet sees no open port.
