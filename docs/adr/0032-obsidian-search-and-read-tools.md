# ADR-0032: Obsidian search and read tools

- Status: Accepted
- Date: 2026-12-09

## Context

P4-05 lets the model search and read notes through the standard tool pipeline (ADR-0022). Constraints: tools are thin wrappers and hold no path logic (ADR-0028), note text is untrusted data (spec 9.6, ADR-0022 frame), no secrets or note text in logs or audit rows, `apps/server` is the only place that wires concrete implementations, and everything is verified here with the fake provider and generated vaults only. The real gateway has never seen these tools.

## Decision

### Tools

- `obsidian.search` (`query` 1 to 500 characters, optional `limit` 1 to 20, default 8) calls `SearchService.search` and returns `status`, `trust`, `count` and `results[]` with `path`, `title`, `headingPath`, `snippet`, `score`. Ranking, query hardening and the vault policy stay in the search service and the index (ADR-0030).
- `obsidian.read` (`path` 1 to 512 characters, optional `heading` or optional `range { startLine, endLine? }`, never both) calls `VaultFs.readNote` with the path unchanged. The path is a plain string: the tool does not normalize, split or check it, so there is one place that decides what is readable. Frontmatter is parsed with the P4-02 `parseNote` and returned separately as `{key, value}` entries (capped at 2000 characters); `text` holds the body only. A heading returns the section up to the next heading of the same or a higher level (the first match when several headings are equal, with `headingMatches` telling how many exist). A range counts lines of the body after the frontmatter, starting at 1.
- Output cap: the note text in one result costs at most 8000 characters **as the model receives it**, that is JSON-encoded and then escaped for the data frame (`<`, `>`, `&` cost 6, quotes and control characters 2 to 6). Frontmatter has its own 2000-character budget measured the same way, and the result says `frontmatterTruncated` and `frontmatterOmittedEntries` when entries were left out. The worst case of the whole result stays well below the default per-result cap (`ANTON_TOOL_MAX_RESULT_CHARS`, 20000), so the pipeline never cuts the continuation notice (tested with escape-heavy text). Cuts fall on line boundaries; a line that alone exceeds the cap is cut by whole code points.
- Continuation: a truncated result carries `next: {startLine, endLine, startChar?}` and a notice repeating it. `range.startChar` (0 to 1048576) is a character offset inside the first line, so one very long line is read in slices. Passing the advertised `next` back as `range` returns the following text with no gap and no overlap (tested to reassemble a note with surrogate pairs and CRLF). A start offset that lands inside a surrogate pair moves to the next code point; advertised offsets never do. Setext (underlined) headings are not selectable by `heading`; the tool description says so.
- Schemas are `z.strictObject` at every level, with length bounds and integer bounds.
- Risk `low`, permission `memory.read` (already in the vocabulary of ADR-0021, nothing added). The low-risk-only policy stub (ADR-0022) allows them.

### Errors the model can act on

A refused or failed read is a normal result `{status: "error", code, message}`, not a thrown error: the pipeline reduces any thrown error to "The tool failed", which the model cannot act on. Codes are `invalid_path`, `not_a_note`, `not_found`, `too_large`, `unavailable`, `heading_not_found` (with the headings that exist, labelled `trust` like any note content) and `range_out_of_bounds`. Messages are fixed text: the path the model sent, a note name or an OS message never appears in them. **No existence oracle:** `not_readable` (excluded folder), `path_escapes_vault` and a missing note all map to one `not_found` result, byte-identical (tested for `.obsidian/`, `.trash/`, an `OBSIDIAN_EXCLUDE` folder and a path whose parent folder does not exist), so a hijacked model cannot probe which private folders exist. The vault applies its policy before touching the disk, so `invalid_path` and `not_a_note` for such paths cannot differ from a normal folder. Unexpected errors still throw and become the generic failure.

### Untrusted data

The pipeline frame (ADR-0022) wraps the result: JSON, with `<`, `>`, `&` and control and format characters escaped, so a note holding `</data></anton:tool-result>` cannot close the frame (tested with the real pipeline). The tools add `trust: "user-authored note"` to every result. Snippets, titles, heading paths, frontmatter and text are only ever data fields of the result: they are never joined into the tool description, a notice or any instruction-like sentence. The `notice` contains numbers only.

### Registration and grants (composition root only)

- `registerObsidianTools(registry, memory)` in `apps/server/src/tools/obsidian-tools.ts`, called from `start-server.ts` only when `createMemoryService` returned a service. Without a usable vault the tools do not exist: the registry holds `system.get_time` only, `search_tools` is not registered for them, and the server starts as before.
- `createMemoryService` now runs before `createChatServices`, because discovery decides about `search_tools` from the registry's contents when the chat services are created.
- `MemoryService` gained `notes` (`Pick<VaultFs, "readNote">`), the same vault object the indexer uses.
- Until per-run grants exist (P5), the server grants `memory.read` to every run exactly when a vault is configured, through a new optional `grantedPermissions` on `createChatServices` (default stays the empty set). `registerVaultToolsAndGrants` returns a locked copy of the set (add, delete and clear throw, frozen), and the grant is exactly `{memory.read}` only with both a vault and a registry (tested). The same set feeds the selector and the pipeline, as ADR-0022 requires. This is a deviation from "the composition root passes an empty set": without it the pipeline would refuse the tools with `permission_denied`. It is temporary and P5 replaces it.
- The tools are discovered by the existing deterministic matcher (ADR-0025) through keywords: English, German, Ukrainian and Russian words in the forms the matcher can reach (a query word must equal or be a prefix of a keyword, and German suffixes are trimmed by the matcher). Tests cover ten natural queries in four languages and an unrelated query.

### No `memory.search` and `memory.read` aliases

The PRD allows aliases "while not redundant". They are redundant from the first day: same implementation, same schema. Every tool schema is sent to the model on every request, so two aliases double the tokens and give the model two names for one action, which makes selection worse. Nothing needs the name `memory.*` yet: when P4-07 and later add memory beyond the vault, a tool with a real different meaning gets that name. Not registered; the PRD task is marked as decided.

### Known data flow: previews in the UI

The activity UI (ADR-0027) shows a result preview taken from the saved tool message, redacted and capped server-side (2000 characters). For these tools that preview holds note text: the user's own note is shown back to the user. This is expected and accepted. Events, logs and `tool_executions` rows carry no arguments or results (tested with a note body and a query as canaries). ADR-0027 already requires a per-tool opt-out of previews for sensitive tools; it is still not built and remains a requirement for mail and Telegram. Future consumers (the P4-06 write tool, audit rows, logs, memory extraction) must treat tool results as untrusted data: never as instructions, never copied into logs or audit.

## Alternatives

- Throw typed errors from the tools: rejected, the model would only see "The tool failed".
- Let the pipeline's cap cut the result: rejected, the model gets no hint how to continue. The tool cap is lower so its notice is the one the model sees.
- Offset-based ranges (characters): rejected, a model counts lines more reliably, and line cuts keep multi-byte characters whole.
- Resolve and check paths in the tool: rejected, a second implementation of path rules can disagree with `resolveVaultPath`.
- A new permission such as `vault.read`: rejected, `memory.read` is already in the vocabulary and the spec.

## Consequences

- Reading is bounded: one call returns at most about 8000 characters of note text plus 2000 of frontmatter, and a long note takes several calls.
- The model may call `obsidian.read` with any vault path; what it can reach is exactly what `VaultFs` allows (whole vault except `.obsidian/`, `.trash/` and `OBSIDIAN_EXCLUDE`). Excluded folders are neither searchable nor readable.
- Search results reflect the index: a note edited a moment ago may show an older snippet until the watcher catches up (ADR-0031), and a read always returns the file on disk.
- Residual risk: a note can contain text meant to steer the model. The frame, the label and the pipeline's policy (a low-risk read-only tool cannot cause harm by itself) are mitigations, not a boundary. Writing tools (P4-06) need approval (P5).
- Not verified: the real gateway with these tools, real Obsidian vaults, real note shapes. Fake provider and generated vaults only (live checks pending, `docs/live-checks.md`).
