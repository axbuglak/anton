# Setup guide: connecting Anton's services

Everything is configured in one file. Copy `.env.example` to `.env` (it is gitignored) and fill in only what you want. A blank value means off. Config is read once at start, so restart the server after any change.

```bash
cp .env.example .env
pnpm install
pnpm dev          # the server on :3000 and the web UI (Vite, usually http://localhost:5173)
```

Status: every integration below was built and tested against mocks, fakes and generated data only. None has run against the real service yet. Work through [live-checks.md](live-checks.md) in order: the gateway first, then one integration at a time.

## 1. The model (needed to chat)

Without a model Anton starts but cannot answer.

```
MODEL_PROVIDER=ibm-gateway
IBM_GATEWAY_BASE_URL=https://api.servicesessentials.ibm.com/
IBM_GATEWAY_API_KEY=<your key>
IBM_GATEWAY_MODEL=claude-sonnet-5-5
```

Check it first with `pnpm provider:ask` (see [live-checks.md](live-checks.md)). To try the whole UI without a key, run `pnpm dev:fake`, which uses a scripted fake model.

## 2. Obsidian

```
OBSIDIAN_VAULT_PATH=/absolute/path/to/your/vault
OBSIDIAN_EXCLUDE=Finance,Health      # folders to keep private, relative to the vault
OBSIDIAN_WATCH=true                  # re-index notes as you edit them
```

- **Reading:** everything except `.obsidian/`, `.trash/` and `OBSIDIAN_EXCLUDE`. On start Anton scans the vault and builds a search index in the database. The index is rebuildable, and your notes stay the source of truth.
- **Writing:** only inside `Anton/` in the vault, never to your own notes. It needs both settings, and every note is an approval you must accept:
  ```
  OBSIDIAN_WRITE_ENABLED=true
  OBSIDIAN_WRITABLE_FOLDERS=Anton/Inbox
  ```
- **Memory saving** (`MEMORY_REMEMBER_ENABLED=true`): the model can propose memories about you. Each needs your approval and then waits in the review queue until you confirm it.
- Try it on a copy of your vault first. The real vault has never been used.

### Viewing what Anton knows

Open `/memory` in the web UI:

1. **Notes search** across the vault.
2. **Memory review queue:** confirm, edit, reject or delete each proposed memory. Nothing is trusted until you confirm it.
3. **Index status** and a **Reindex** button.
4. **"Used:" chips** under each answer show which notes and memories fed it.

Anton does not draw a note graph. To browse the notes themselves, open the vault in Obsidian as usual. Anything Anton created is in `Anton/`.

## 3. Brave web search

1. Create a key at brave.com/search/api. Check the plan's rate limit and whether results may be stored.
2. Set `BRAVE_SEARCH_API_KEY=<key>` and restart.
3. Ask a current-events question. The answer should cite URLs.

Without the key the `web.search` tool does not exist. A 401 from Brave hides the tool for about five minutes, then it recovers on its own.

## 4. Telegram

1. Message **@BotFather** on Telegram, send `/newbot`, and keep the token.
2. Message **@userinfobot** to get your numeric user id.
3. Set all three. The bot exists only when all are set:
   ```
   TELEGRAM_BOT_TOKEN=<token>
   TELEGRAM_ALLOWED_USER_IDS=<your id>
   TELEGRAM_ALLOWED_CHAT_IDS=<your id>     # the same number: it is a private chat
   ```
4. Restart, open the bot and send `/start`.

Only you are served. Anyone else is ignored without a reply. It uses long polling, so no public URL is needed. You can approve with a button only when the message shows everything the action will do. Otherwise the bot sends you to the web app. High-risk actions are never approvable from Telegram. Details: [ADR-0057](adr/0057-telegram-integration.md).

## 5. Home Assistant

1. In Home Assistant, create a **long-lived access token** from your profile. A dedicated low-rights user is safer.
2. Set:
   ```
   HOMEASSISTANT_URL=http://homeassistant.local:8123
   HOMEASSISTANT_TOKEN=<token>
   HOMEASSISTANT_ALLOWED_ENTITIES=sensor.living_room_temperature,light.kitchen
   ```
   Plain `http://` or `ws://` is accepted only for a local network host. Use `https://` otherwise.
3. Anton sees only the entities you list. To allow control, add per-entity services in a JSON file and point `HOMEASSISTANT_CONFIG_FILE` at it. The format is in [ADR-0058](adr/0058-home-assistant-integration.md).

Every control action needs your approval. Locks, covers, alarms, scenes, scripts and unknown domains are high risk and stay blocked unless you enable high risk in your policy file. Do not allowlist entities that are relays for a lock or a garage door.

## 6. MCP servers (optional)

Write a JSON config file and set `ANTON_MCP_CONFIG_FILE=/path/to/mcp.json`. Servers are off by default. Open `/integrations` to review each server's tools, approve them and toggle them. Format: [ADR-0044](adr/0044-mcp-client-and-server-config.md).

## 7. Phone, push and remote access

Reach Anton from your phone over Tailscale, with HTTPS in front (`tailscale serve`). Setup, firewall rules and the threat model: [remote-access.md](remote-access.md).

```
ANTON_AUTH_MODE=required
ANTON_ALLOWED_ORIGINS=https://<host>.<tailnet>.ts.net
ANTON_COOKIE_SECURE=true
```

On first start the server prints a one-time setup token. You enter it in the app to pair a device.

- **iPhone:** open the site in Safari, then Share and Add to Home Screen, and pair inside the installed app. See [mobile-client.md](mobile-client.md).
- **Push:** run `pnpm push:vapid`, put the three printed values in `.env` (`ANTON_PUSH_VAPID_PUBLIC_KEY`, `ANTON_PUSH_VAPID_PRIVATE_KEY`, `ANTON_PUSH_VAPID_SUBJECT`), then enable push from the bell panel on each device.
- **macOS app:** see [desktop-client.md](desktop-client.md). It was never built on a Mac.

## 8. Production container

Compose files and a read-only image are in `infrastructure/docker`. Use `.env.production` with `ANTON_AUTH_MODE=required`. See [14_DEPLOYMENT_AND_OPERATIONS.md](14_DEPLOYMENT_AND_OPERATIONS.md), including backup and restore.

## Where things are in the UI

| Path            | What it does                                                      |
| --------------- | ----------------------------------------------------------------- |
| `/`             | Chat                                                              |
| `/memory`       | Your notes, memories to review, index status                      |
| `/approvals`    | Actions waiting for your yes or no (the header badge counts them) |
| `/integrations` | Switch each service on or off, review MCP tools                   |
| `/tasks`        | Reminders, jobs, failures, retry and cancel                       |
| `/audit`        | A read-only log of what happened                                  |
| Bell            | Notifications and push settings                                   |

## Safety notes

- Never commit `.env`, and keep tokens out of chats and prompts.
- Start with a copy of your vault, and keep private folders in `OBSIDIAN_EXCLUDE`.
- If something is wrong, `/integrations` switches a service off at once. To stop everything, stop the process. There is no pause-all for schedules and push yet (see [security-review-phases-6-to-10.md](security-review-phases-6-to-10.md)).
