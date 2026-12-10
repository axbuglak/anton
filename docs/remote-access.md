# Private remote access

Decision: [ADR-0062](adr/0062-private-remote-access-tailscale.md) (Proposed: you must confirm Tailscale, the spec leaves the choice open). Threat model and rotation: [remote-access-threat-model.md](remote-access-threat-model.md). Spec refs: 14.7, 9.9. Auth: [ADR-0042](adr/0042-client-auth-and-sessions.md). Phone client: [mobile-client.md](mobile-client.md).

**Status: nothing here ran against a real tailnet or a real phone.** The configuration refusals, the Host, Origin and session rules and the exposure script are tested with generated configs and local servers only. The real checks are pending in [live-checks.md](live-checks.md).

## Shape

```text
phone / laptop (on the tailnet)
   -- HTTPS, tailnet certificate -->  tailscale serve  (host, port 443)
   -- http://127.0.0.1:3000 ------->  container (published on host loopback only)
```

Nothing else listens beyond loopback. The container port is published as `127.0.0.1:3000:3000` in `infrastructure/docker/compose.production.yaml`: leave it. SQLite lives in a volume with no network service. Anton has no MCP server port and no worker port. MCP servers it uses as a client run as child processes or outbound connections (ADR-0044).

## Setup

1. Install Tailscale on the Anton host and your devices, and sign in to one tailnet. In the admin console enable MagicDNS and HTTPS certificates. Keep device sharing off.
2. Note the host's tailnet name, `<host>.<tailnet>.ts.net` (placeholders here).
3. In `.env.production`:

   ```text
   ANTON_AUTH_MODE=required
   ANTON_ALLOWED_ORIGINS=https://<host>.<tailnet>.ts.net
   ANTON_COOKIE_SECURE=true
   ```

   `ANTON_HOST` is `0.0.0.0` inside the container (set in Compose, only reachable through the loopback publish). Running the server directly on the host without a container: leave `ANTON_HOST=127.0.0.1` and the same three variables, the proxy reaches loopback. Never set `ANTON_HOST` to a public or LAN address, and do not list `http://` origins other than loopback.

4. Start Anton, then front it (runs in the background and survives reboots):

   ```bash
   docker compose -f infrastructure/docker/compose.production.yaml up -d --build
   tailscale serve --bg --https=443 http://127.0.0.1:3000
   tailscale serve status
   ```

   Never run `tailscale funnel`: it publishes the name on the internet.

5. Read the one-time setup token from the log (`... logs anton | grep "SETUP TOKEN"`), open `https://<host>.<tailnet>.ts.net` on the phone and pair. Install the PWA from there ([mobile-client.md](mobile-client.md)). The token is single use and expires after 15 minutes.

## What the server refuses

The server fails at startup, with a message that names the variable and never its value:

- A non-loopback `ANTON_HOST` with `ANTON_AUTH_MODE=localhost-dev` (the default): refused.
- `ANTON_AUTH_MODE=required` on a non-loopback bind with no explicit `ANTON_ALLOWED_ORIGINS` (the development defaults do not count): refused.
- A wildcard, a path, or a malformed origin: refused.

At request time only the loopback names and the listed origins' hosts are accepted as `Host`, and only listed `Origin` values. The raw tailnet IP is not a listed name: use the `.ts.net` name. Anything else gets 403 before authentication, and no route is public except health, auth status and pairing. With `ANTON_COOKIE_SECURE=true` the cookie is `__Host-anton_session; Secure; HttpOnly; SameSite=Strict`, so plain http does not sign in.

## Recovery

Per-session revoke (Sessions page or API) works in both setups. Revoke everything in the Compose deployment with `docker compose -f infrastructure/docker/compose.production.yaml exec anton node apps/server/dist/cli/auth-revoke-all.js`, then restart the container. `pnpm auth:revoke-all` is for a direct, non-container install only: the production image has no pnpm or tsx, and the script reads `.env`, not `.env.production`.

## Firewall

Default deny inbound on the host. No public port forwarding on the router, none, ever.

Linux with `ufw` (adapt to nftables):

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow in on tailscale0        # the tailnet interface only
# do not add: ufw allow 3000, 80 or 443 on the physical interface
sudo ufw enable
```

Docker publishes ports through its own iptables rules and can bypass ufw. That is why the Compose port is bound to `127.0.0.1`: it is not reachable from the LAN regardless of ufw. Check with the script below rather than trusting the rule set. Tailscale ACLs: allow only your own devices to reach the host on 443. On a Mac host, enable the application firewall and block incoming connections for everything except Tailscale.

## Verify exposure

```bash
node infrastructure/scripts/verify-exposure.mjs --host <host>.<tailnet>.ts.net
# or pnpm exposure:verify --host ...   (flags: --app-port 3000 --front-port 443 --never 80,8080 --out file.json)
```

It sends no credentials. From a tailnet device it expects: the app port 3000 closed, 443 open, `GET /api/v1/conversations` through the front answers Anton's fixed 401 body (another service's 401 fails), no SQLite file at common paths, and every "never" port (80, 3001, 5432, 6379, 8000, 8080, 9229 and others, extendable with `--never`) closed. The JSON records `refused` (definite) apart from `filtered` (a timeout, a firewall dropping packets: accepted as closed but labelled) and `error` (no route or DNS: never counts as closed). `--out` must be a relative path inside `storage/`. The JSON result goes to `storage/exposure/<time>.json` (gitignored) and the exit code is 1 on any failure. Run it twice from a device that is not the Anton host:

1. On the tailnet, with the tailnet name: must pass.
2. Off the VPN (phone on mobile data, Tailscale off), against the tailnet name and against your home's public IP: the name should not resolve or connect and every port is closed. In this run the "front open" check is expected to fail, which is the point: nothing is reachable. Record both result files.

A listening-socket cross-check on the host: `ss -tlnp` (Linux) or `lsof -iTCP -sTCP:LISTEN -nP`. Only `127.0.0.1:3000` (the container publish) and tailscaled should be there.
