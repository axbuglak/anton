# 4. Technology Stack

This is the default proposal. The coding agent should verify current stable versions before installing packages and record actual versions in the lockfile.

## 4.1 Backend

### Node.js + TypeScript
Use a supported Node.js LTS release available at implementation time. The project is intended to move between macOS and Linux.

TypeScript should use strict compiler settings. Prefer explicit types at module boundaries.

### Fastify
Use Fastify for HTTP routing, request validation integration and streaming endpoints. Keep route handlers thin.

### Zod
Use Zod or an equivalent schema library for runtime validation of:
- Environment configuration.
- HTTP request bodies.
- Tool arguments.
- Internal structured payloads.

Avoid maintaining duplicate schemas where practical. If JSON Schema is required by an external provider or MCP, generate or derive it from a single source of truth where reliable.

### Pino
Use structured logging. Redact secrets and sensitive fields. Include request/run/correlation IDs.

## 4.2 Frontend

### React + Vite
Use React with Vite for the first web client. Keep the frontend independent from backend internals through a typed API client.

Use a modest component system. Avoid overbuilding a design system before the product's visual language is established.

Pinned web libraries (P2-06, [ADR-0017](adr/0017-web-client-and-api-client.md)): `react` and `react-dom` 19.3.1, `vite` 8.3.8, `@vitejs/plugin-react` 6.3.0, and for tests `jsdom` 31.0.1 with `@testing-library/react` 16.3.3. Lint uses `eslint-plugin-react-hooks` 7.1.1. There is no data-fetching library: the chat and the conversation list use plain hooks and reducers (P2-08, [ADR-0019](adr/0019-conversation-navigation-and-history-ui.md)). Routing is in-house: a small History API router (`apps/web/src/routing/`) with typed navigation and no dependency. `react-router` 8.5.3 (too new, extra transitive packages), `wouter` and TanStack Query were rejected; revisit when the app has more than a few routes. The web app talks to the backend only through `packages/api-client`, and the built UI is not served by the backend until P10-01. Markdown in assistant messages is rendered by an in-house sanitizing renderer in `apps/web/src/chat/markdown/` (typed AST to React elements, no HTML string, no new dependency; P2-07, [ADR-0018](adr/0018-chat-ui-run-state-and-markdown-rendering.md)). `react-markdown` with `remark-gfm` and `marked` with DOMPurify were rejected, and tables are not supported.

### Future mobile
React Native with Expo is a candidate because it shares TypeScript skills and can reuse API contracts. This is a future decision, not a dependency of the first release.

### Future macOS
Tauri is a candidate for packaging the web client as a desktop app. Keep native functionality behind a small bridge and do not assume all browser APIs exist in the desktop shell.

## 4.3 Database

Use SQLite initially for:
- Conversations and messages.
- Runs and tool executions.
- Approval records.
- Jobs and schedules.
- Integration metadata.
- Search indexes and sync cursors.

Enable WAL mode where supported and appropriate. Keep database files on a local filesystem, not a network filesystem. Back up the database consistently.

Use a mature Node SQLite binding selected after checking compatibility with the chosen Node version and target platforms. Do not choose an experimental API merely to avoid a dependency.

## 4.4 Search

- SQLite FTS5 for full-text search.
- Local embeddings for semantic retrieval when needed.
- Start with a simple exact vector search if the dataset is small.
- Benchmark before adding a vector extension or separate vector database.

## 4.5 Communication

- HTTP for commands and queries.
- Server-Sent Events for assistant streaming and one-way status events.
- WebSockets only for genuinely bidirectional, low-latency sessions such as live audio.
- Web Push for supported browser notifications.

## 4.6 Deployment

- Docker Compose for repeatable Linux deployment.
- Environment variables for configuration.
- Persistent volumes for database, vault, files and backups.
- Tailscale or equivalent private networking for remote access.

Docker is optional for local Mac development. The application should also be runnable directly with Node during development.

## 4.7 Avoid initially

Do not add Kubernetes, Kafka, RabbitMQ, Redis, PostgreSQL, Qdrant, a separate API gateway, or a complex agent framework unless an observed requirement justifies it.

Do not add a framework just because it has agent terminology. The custom runtime should remain small and testable.


---

