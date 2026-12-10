# Remote access: threat model and credential rotation

Setup: [remote-access.md](remote-access.md). Decision: [ADR-0062](adr/0062-private-remote-access-tailscale.md). Spec refs: 14.7, 9.9. Single user, single owner (ADR-0042).

## Who can reach it

| Actor                                         | Can reach                       | Stopped by                                                                                                                                             |
| --------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The internet                                  | Nothing                         | No port forwarding, loopback publish, no funnel. Verified with `verify-exposure`.                                                                      |
| Same LAN as the host                          | Nothing                         | The app port is bound to `127.0.0.1`.                                                                                                                  |
| A device on your tailnet                      | The HTTPS name                  | Tailscale ACLs, then session auth: every route but health, auth status and pairing answers 401 without a session.                                      |
| A website you visit                           | Nothing                         | `Host` and `Origin` allowlist, Fetch Metadata check, `SameSite=Strict`, a CSRF header on writes. A DNS-rebinding name is refused with 403.             |
| Someone with the setup token                  | Pairing, once, for 15 minutes   | The token is hashed at rest, single use, rate limited, only shown on the console. A container log holds it: treat the log as sensitive until you pair. |
| Someone with your tailnet account or a device | Everything a tailnet device can | Keep 2FA on the identity provider, remove lost devices at once. They still need a session.                                                             |

## What a stolen session allows

A session is a bearer credential for the whole single-user app: reading every conversation, memory record and searched note, sending messages (which spend gateway quota), and deciding approvals. So a thief could approve a pending write. It cannot: read the gateway key, the Brave key or any other secret (they are not in any response), change policy or tool permissions (no route does), see the setup token, or write outside the paths the tools allow. Approvals stay bound to the exact tool and arguments. A session lasts at most 30 days absolute and expires after 7 idle days (ADR-0042). A browser cookie is `HttpOnly`, so page script cannot read it. A bearer token lives wherever you put it, so mint one only when needed.

## Revoking

- One session: Sessions page (or the session revoke API), revoke. It works the same in the container and in a direct install. An open answer stream of that session stops at once.
- Everything, Compose deployment: `docker compose -f infrastructure/docker/compose.production.yaml exec anton node apps/server/dist/cli/auth-revoke-all.js` (console access is the proof; the container's own environment gives it the `/data/anton.sqlite` path), then `docker compose -f infrastructure/docker/compose.production.yaml restart anton`. Direct install without a container only: `pnpm auth:revoke-all` (it reads `.env`, not `.env.production`, and needs the repo with its dev tools). A new setup token is printed at the next start, and you pair again.
- Lost phone: revoke its session, remove it from the tailnet admin console, and revoke-all if the phone was unlocked.

## After suspected exposure

Do these in order, and write down the date.

1. Contain: `tailscale serve reset` (or stop the container) and revoke every session (command above). Remove unknown devices from the tailnet.
2. Read the audit trail (`/audit`, filter by time) for `auth.*`, `approval.*` and `tool.executed` events you did not cause. Check the vault `Anton/` folder and the memory review queue for items you did not create, and reject them.
3. Rotate secrets by the runbook below, starting with the ones with money or data behind them.
4. Run `verify-exposure` again from outside, then restart and pair fresh.
5. Find the cause (a rule, a published port, a leaked token, a lost device) and fix it before reopening access.

## Credential rotation runbook

Secrets live only in `.env` and `.env.production` (gitignored), never in the image or the repo. Rotate by creating the new one first, then updating the file, restarting, then revoking the old one at its provider. Do not paste secrets into chats, tickets or shell history.

| Credential             | Where it is set                      | Rotate                                                                                                                                   |
| ---------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Model gateway key      | `IBM_GATEWAY_API_KEY`                | Issue a new key at the gateway, edit the env file, restart, run one chat, revoke the old key.                                            |
| Brave Search key       | `BRAVE_SEARCH_API_KEY`               | Create a new key in the Brave dashboard, edit, restart, run one search, delete the old key.                                              |
| Telegram bot token     | Telegram integration setting (if on) | Revoke it with the bot owner (BotFather), set the new token, restart. Also review the chat allowlist.                                    |
| Home Assistant token   | Home Assistant integration (if on)   | Delete the long-lived token in the HA profile, create a new one, set it, restart. Scope it to the entities Anton needs.                  |
| MCP server credentials | The MCP config (if on)               | Rotate at each MCP server's provider, update the config, restart.                                                                        |
| Sessions               | Database                             | Revoke-all command above, restart.                                                                                                       |
| Setup token            | Database (hashed), console on start  | Issued fresh each start while no web session is active. Revoke-all then restart gives a new one. Clear any log that printed the old one. |
| Tailscale access       | Tailscale admin console              | Remove devices, expire node keys, rotate auth keys, review ACLs and sharing.                                                             |

Check after rotating: `grep -rn` the repo for the old value (it must not appear), and look at the container log for the key name only, never the value (the redactor masks only the gateway key, the Brave key and the `ANTON_REDACTION_LITERALS` values, so a Telegram, Home Assistant or MCP secret is not masked: never put one in a URL or message).

## Residual risks

- TLS ends on the host, and the proxy (`tailscaled`) is trusted for transport. A compromised host exposes everything.
- Anyone who can run commands on the host can read the database and `.env.production`. Disk encryption and host hardening are outside this document.
- Sessions are not bound to a device. A copied cookie works from another tailnet device until revoked.
- No second factor in the app. The tailnet identity is the first factor, the session the second.
- Not verified: a real phone, a real tailnet and the off-VPN scan. See [live-checks.md](live-checks.md).
