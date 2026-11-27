# 10. Interfaces and Backend API

## 10.1 Client architecture

All clients use the same backend:
- Web client first.
- Mobile client later.
- macOS client later.
- Voice mode later.

Clients must not call the model provider directly. Provider credentials remain on the backend.

## 10.2 Communication choices

### HTTP
Use HTTP for:
- Creating/listing conversations.
- Sending user messages.
- Fetching history.
- Approving/rejecting actions.
- Updating settings.
- Managing integrations.

### Server-Sent Events
Use SSE for:
- Streaming assistant text.
- Run lifecycle events.
- Tool activity.
- Approval-required notifications.
- Completion/failure events.

### WebSockets
Reserve for live bidirectional sessions where SSE is insufficient, particularly low-latency audio streaming.

## 10.3 Conceptual endpoints

Exact endpoint naming can be refined during implementation. Keep the API versioned.

```text
GET    /api/v1/health
GET    /api/v1/conversations
POST   /api/v1/conversations
GET    /api/v1/conversations/:id
PATCH  /api/v1/conversations/:id
GET    /api/v1/conversations/:id/messages
POST   /api/v1/conversations/:id/messages
GET    /api/v1/runs/:id
POST   /api/v1/runs/:id/cancel
GET    /api/v1/runs/:id/events
GET    /api/v1/approvals
POST   /api/v1/approvals/:id/approve
POST   /api/v1/approvals/:id/reject
GET    /api/v1/memory/search
GET    /api/v1/integrations
POST   /api/v1/integrations/:id/enable
POST   /api/v1/integrations/:id/disable
```

Do not expose a generic endpoint that lets a client invoke arbitrary tools without policy checks.

## 10.4 Streaming protocol

SSE events should be versioned and typed. Example conceptual event:

```json
{
  "type": "assistant.delta",
  "runId": "run_...",
  "conversationId": "conv_...",
  "timestamp": "ISO-8601",
  "payload": {
    "text": "Hello"
  }
}
```

Potential event types:
- `run.started`
- `assistant.delta`
- `assistant.message`
- `tool.requested`
- `tool.started`
- `tool.completed`
- `approval.required`
- `run.completed`
- `run.failed`
- `run.cancelled`

Do not send hidden chain-of-thought. User-facing activity should be concise operational status.

## 10.5 Web UI features

Initial UI:
- Responsive two-panel layout.
- Conversation sidebar.
- Main message view.
- Composer with send/cancel.
- Streaming response display.
- Tool activity indicator.
- Approval card.
- Error and connection status.
- Basic settings.

Later UI:
- Memory browser.
- Tool/integration management.
- Job/task dashboard.
- Voice mode.
- Usage information.
- Search across conversations.

## 10.6 Client authentication

Local-only development may use a development mode bound to localhost. Before remote access, implement authentication and session management.

For a single-user deployment:
- Pairing or one-time setup token.
- Secure session cookie or equivalent.
- CSRF protections where applicable.
- Rate limiting on sensitive endpoints.
- Revoke sessions.
- Do not embed gateway credentials in clients.

## 10.7 API compatibility

Generate and maintain an OpenAPI specification where practical. Use shared request/response types for web and future clients, but do not couple clients to internal database models.


---

