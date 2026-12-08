# 19. Suggested Repository Structure

The exact layout can evolve, but preserve clear boundaries.

```text
Anton/
├── apps/
│   ├── server/
│   │   └── src/
│   │       ├── api/
│   │       ├── application/
│   │       ├── config/
│   │       └── main.ts
│   ├── web/
│   │   └── src/
│   │       ├── app/
│   │       ├── components/
│   │       ├── features/
│   │       └── lib/
│   ├── mobile/                 # future
│   └── desktop/                # future
│
├── packages/
│   ├── domain/
│   ├── agent-runtime/
│   ├── model-providers/
│   │   ├── contracts/
│   │   └── adapters/
│   ├── tool-registry/
│   ├── policy/
│   ├── memory/
│   ├── database/
│   ├── jobs/
│   ├── voice/
│   ├── api-client/
│   └── shared/
│
├── integrations/
│   ├── obsidian/
│   ├── web-search/
│   ├── telegram/
│   ├── home-assistant/
│   ├── gmail/
│   └── goodnotes-ingestion/
│
├── docs/
│   ├── adr/
│   └── ...
│
├── infrastructure/
│   ├── docker/
│   └── scripts/
│
├── data/                       # gitignored runtime data
├── .env.example
├── package.json
├── pnpm-workspace.yaml         # if pnpm is selected
└── README.md
```

## Boundary guidance

- `domain`: shared domain types and invariants.
- `agent-runtime`: provider-neutral orchestration.
- `model-providers`: vendor-specific adapters.
- `tool-registry`: tool metadata, `defineTool` authoring helper, the registry and the read-only `ToolCatalog` (no execution, no policy).
- `policy`: authorization and approvals.
- `memory`: retrieval and memory workflows. Today: the note indexer, the FTS5 query sanitizer and the `SearchService` (ADR-0030). It owns the `NoteSource` and `NoteAnalyzer` ports, so it never imports an integration; `apps/server` wires the vault and the parser to them.
- `database`: schema, migrations and repositories.
- `jobs`: scheduler and durable queue.
- `voice`: speech adapters and voice session contracts.
- `api-client`: typed client for web/mobile/desktop.
- `integrations`: external service adapters. `integrations/obsidian` (`@anton/integration-obsidian`) is the read-only, path-safe vault access (ADR-0028).

Avoid creating a package for every tiny utility. A package should represent a meaningful boundary.


---

