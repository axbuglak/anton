# P10-04 — Private remote access

**Phase:** 10 · **Depends on:** P10-01, P5-06 · **Size:** M

## Goal
Reach Anton from the phone and laptop over a private network, with authentication and TLS, and with no public exposure.

## Scope
- Set up Tailscale or an equivalent on the host (confirm the choice with the user, the spec leaves it open). Access only through the private network address.
- TLS for remote connections: the tailnet's HTTPS certificates or an equivalent. Cookies get the `Secure` flag, and the CORS and origin allowlist is updated for the real hostnames.
- The server binds to the private interface or sits behind the host's proxy. `AUTH_MODE=required` is enforced (P5-06 already refuses unsafe combinations).
- Verify that the SQLite file, MCP ports and any worker ports are not reachable remotely, using a port scan from another device.
- Document the threat model for remote access (spec §14.7): who can reach it, what a stolen session allows, how to revoke it, and what to do after suspected exposure (rotate the gateway key and sessions).
- Firewall rules documented. There is no public port forwarding.

## Out of scope
A public domain, a public reverse proxy, multi-user access.

## Design
- Network exposure is configuration and documentation. The code change is limited to the origin and cookie settings.

## Tasks
- [ ] Network setup guide and the config changes.
- [ ] Port-scan verification and a recorded result.
- [ ] Threat-model document and a credential-rotation runbook.
- [ ] Test unauthenticated and revoked-session access over the remote address.

## Acceptance criteria
- The phone reaches Anton over the private network with TLS.
- Unauthenticated remote requests are rejected.
- A port scan from outside the private network finds nothing open.

## Verification
From a device off the home network without the VPN, confirm that nothing is reachable. With the VPN, confirm that login works.

Spec refs: §9.9, §14.7, §15 Phase 10.
