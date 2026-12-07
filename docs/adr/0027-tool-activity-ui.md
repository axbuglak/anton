# ADR-0027: Tool activity in the UI

- Status: Accepted
- Date: 2026-12-07

## Context

P3-08 shows tool use in the chat: compact rows with name, status and duration, and expandable arguments and a result preview, live and after a reload. The tool events carry facts only (ADR-0023), and `tool_executions` holds hashes and sizes only (ADR-0022, CLAUDE.md). The message DTO hid tool calls and results entirely (P2-02). Tool results are untrusted data, and the arguments are model output.

Not known: how real tool output looks in the browser. Only the fake provider and jsdom were used.

## Decision

Source of previews. The stored rows already hold the arguments (`toolCalls` of the assistant row) and the framed result (the `tool` row). The message DTO gains two fields, both required:

- `toolCalls: ToolCallDto[]` on an assistant row: `{ id, toolName, argumentsPreview }`. `toolName` is null unless it is shaped like a tool ID (`isToolId`, the rule of the events), so a name the model invented is not echoed.
- `toolResult: ToolResultDto | null` on a tool row: `{ toolCallId, status, durationMs, preview }`. `status` comes from the row's `outcome` metadata (unknown values read as `failed`), `durationMs` from the `tool_executions` row (`completedAt - startedAt`), and `preview` is the data inside the untrusted frame, without the frame text the model reads.

Redaction and caps happen on the server, in `dto-mappers.ts`, before anything leaves it: the same redactor as the request to the model (`createConfiguredRedactor`: key shapes, the gateway key and `ANTON_REDACTION_LITERALS`), applied first, then a fixed cap of 2000 characters (`MAX_TOOL_PREVIEW_CHARS`, also in the Zod schema) with a visible `[cut]` suffix. `text` stays empty for tool rows. `tool_executions` stays hashes-only: nothing new is stored. `ChatApiDeps` gains `redactor`.

Client. The reducer pairs `tool.requested`, `tool.started` and `tool.completed` by `callOrdinal` into `ToolActivityItem` rows on the assistant message of the round (status running, done, failed or rejected; timed out and cancelled read as failed). The live events carry no previews, so when a run that used tools ends, `useRun` reads the saved messages once and fills the previews by message id and position (`toolDetailsLoaded`). A failed read leaves the rows without details. The history loader attaches each tool row's result to its call (joined over all pages) and drops the tool rows, and a completed assistant row with tool calls but no text is kept as an activity-only row. A call with no saved result reads as failed (the process stopped).

Rendering. `ToolActivity` is a pure component shared by the live and saved views. Every status has a text label, details are a native `<details>`, and previews are React text children in a `<pre>`: never the Markdown renderer, never HTML. A generic "Working…" line shows while a run is busy and no answer text streams yet. The pulse is disabled under `prefers-reduced-motion`. Reasoning is never shown.

On reattach, the saved assistant rows of a turn that used tools are dropped and rebuilt from the replayed events, so a rebuilt tool round cannot land after a saved answer.

Limit badge: not done. `limitReached` is in the final message metadata only, and showing it needs another DTO field with no other use today. The fixed limit notice is already in the answer text (ADR-0023). Left for a later PRD.

Further notes.

- Previews are best-effort masked (patterns and configured literals only). Tools that handle sensitive content (Obsidian, mail, Telegram, later PRDs) must be able to opt out of previews, so the mapper shows no arguments or result for them. This is not built yet: no such tool exists, and it is a requirement on P4 and later.
- A call with no saved result shows as failed (the process stopped before it finished). When a terminal event arrives, rows still running are settled as failed in the same way.
- `toolName` in the DTO uses a shape check only (it looks like a tool ID), while the live events resolve against the catalog and the offered set. A well-formed name that is not offered can therefore show in history but not live. This is accepted: it is the model's own string in a shape that cannot carry markup, and the mapper has no catalog.
- Live previews are filled from the saved messages only when the live and saved call counts of a message are equal, because live rows carry no provider call id.
- Saved results are joined to the nearest preceding assistant row that holds the call id, since provider call ids are unique only within a turn.
- Only a rise in failed or rejected tool calls is announced to screen readers (through the run announcer), never every transition.
- SSE replay on reattach always starts from `seq` 0 (no `Last-Event-ID` is sent by a new stream), which the drop-and-rebuild step in `acceptRun` depends on.

## Alternatives

- A new endpoint for executions: rejected, the rows already hold everything and the list endpoint is the one the history already reads.
- Store previews in `tool_executions`: rejected, it breaks the hashes-only audit rule.
- Put previews in the events: rejected, results would pass through the SSE stream and replay buffers, and the events are contract-tested to carry facts only.
- Redact in the browser: rejected, the secret would already have left the server.
- Render previews as Markdown: rejected, untrusted output.

## Consequences

- Arguments and results are now readable by any client that can read messages, as redacted and capped text. This is the same trust level as the conversation itself.
- Redaction is best-effort pattern masking: a secret with no known shape and not in the literals list is shown. Set `ANTON_REDACTION_LITERALS` for such values.
- The message DTO is a breaking change for any client that parsed the old strict shape (only the web client and api-client exist).
- Live rows fetch the history once more after a tool run. Previews of a very long conversation beyond the page cap may be missing: the rows then show without details.
- Verified in jsdom and against the fake provider only. The manual browser check and the real tool round trip are pending (`docs/live-checks.md`).
