# ADR-0029: Note parsing and chunking

- Status: Accepted
- Date: 2026-12-08

## Context

P4-03 (index) and later PRDs need each note split into searchable chunks that keep heading context and exact provenance. Note text, including its frontmatter, is untrusted input from a synced vault: it can be malformed, huge, or hostile (YAML tags, anchors and alias bombs). Not known: how the real vault looks (chunk sizes, frontmatter shapes). Everything is verified on synthetic fixtures; the real-vault check is a pending user item (`docs/live-checks.md`).

## Decision

- Pure functions in `integrations/obsidian/src/parse`, exported from `@anton/integration-obsidian`: `parseNote(text)` and `chunkNote(parsed, notePath, options)`. No I/O, no workspace imports, only `node:crypto` sha256. The architecture table has no rule against memory-side parsing in an integration, and `packages/memory` does not exist yet. P4-03 (in `memory`) cannot import integrations, so the server will pass the functions in or the code will move then (recorded as a consequence, not decided now).
- `parseNote` never throws and never alters the text. `ParsedNote.text` is the original; all offsets (headings, links, code blocks, chunks) index into it. Output: frontmatter (a `Map`, so `__proto__` is plain data), title (frontmatter `title`, else the first H1), tags (frontmatter `tags`/`tag` plus inline `#tags` outside code), wiki-links (`[[Note]]`, `[[Note|alias]]`, `[[Note#Heading]]`, with offsets), ATX headings, fenced code block ranges (backtick and tilde fences), the note-level sha256 `contentHash`, and typed warnings (`frontmatter_unclosed`, `frontmatter_too_large`, `frontmatter_invalid`, `frontmatter_unsupported`, `note_truncated`). Warnings carry a code and at most a line number, never note content.
- Edge cases: a leading BOM and CRLF are handled without changing offsets; frontmatter without a closing fence is treated as body (nothing is hidden); frontmatter over 64 KiB is skipped with a warning; a note over 1 Mi characters is analyzed and chunked only up to that point, with `note_truncated`, and a surrogate pair is never cut. Setext headings and indented code are not recognised (ATX only), by design.
- YAML: an in-house subset parser, no dependency. Supported: top-level `key: value`, plain, quoted, number, boolean and null scalars, flow lists, block lists, comments. Everything else (tags like `!!js/function`, anchors, aliases, flow maps, nested maps, multi-line block scalars) is refused with `frontmatter_unsupported` or `frontmatter_invalid` and the key is dropped. Nothing is evaluated, nothing expands, so there is no code execution or alias bomb by construction; limits are 64 KiB of frontmatter, 200 keys and 500 list items. Obsidian properties are overwhelmingly flat (title, tags, aliases, dates), which this covers.
- Limits against hostile input: a body line over 4096 characters is plain text (no heading, tag or link work, still counted for offsets and chunked); a frontmatter line over 1024 characters is skipped with `frontmatter_line_too_long`. All scanners are linear (no backtracking regex on untrusted lines: inline code, ATX headings and frontmatter keys are manual scans). Heading text is cut to 200 characters (offsets stay exact). Caps per note: 5000 headings, 5000 links, 500 tags, 5000 chunks, each with a typed warning (`too_many_headings`, `too_many_links`, `too_many_tags`, `too_many_chunks`; chunk warnings come back in `chunkNote`'s result `{ chunks, warnings }`).
- Markdown scope: ATX headings only (setext headings are NOT supported). Indented code blocks (after a blank line, outside lists) and fences inside blockquotes or list items are recognised; other nesting is a known limitation. A `#` after `(` is not a tag, trailing `-` and `/` are stripped from tags, and `[[Note\|alias]]` (table cells) is target `Note`, alias `alias`.
- `chunkNote`: one section per heading (the text from a heading line to the next heading, so a chunk starts with its heading); text before the first heading is its own section. Heading path is the stack of enclosing headings (`Project > Plan > Risks`, skipped levels are fine). A long section is split to `maxChars` (default 1500) preferring a paragraph, then a line break, then a hard cut, with `overlapChars` (default 150, at most a quarter of `maxChars`) repeated at the start of the next piece; `overlap` is recorded on the chunk. A fenced code block is kept whole when it fits (a chunk may grow to 2x `maxChars` for it, or the chunk ends before the block); a block that cannot fit is cut like text. Chunks tile the body from `bodyStart` to `analyzedEnd`; whitespace-only pieces are dropped, so every non-whitespace character is covered. Frontmatter is not chunked (its fields reach the index through `ParsedNote`).
- Ids: `chk_` plus the first 32 hex characters of sha256 over `path`, start and end offsets. The guarantee is only that the same input gives identical ids. An edit shifts the offsets of later text, so later ids change too: the indexer must replace a note's chunks as a set, and unchanged notes are skipped by the note hash. Chunk `contentHash` is sha256 of the chunk text.

- Each chunk ends strictly after the previous one in its section (no piece adds no new text). A cut avoids splitting a surrogate pair or a base character from its combining marks (up to 32 marks). A chunk is at most `maxChars`, or up to 2 x `maxChars` when a fenced code block is kept whole.

## Downstream rules (P4-03, P4-08)

Heading text, titles, link targets, aliases, tags and frontmatter values come from untrusted notes. Never interpolate them into an FTS MATCH expression (quote or parameterize), and frame them as untrusted data in prompts. The frontmatter `Map` must not be turned into a plain object without guarding `__proto__`, `constructor` and `prototype`. `ParsedNote.text` is the raw note: callers must never log a `ParsedNote` or its text.

## Alternatives

- The `yaml` package (safe by default in its `core` schema, with `maxAliasCount`): well maintained, but it is a dependency parsing untrusted input to read a handful of flat keys, and would still need alias and size limits configured correctly. Rejected for now. Revisit if the real vault shows nested frontmatter that matters for search.
- `gray-matter` / `js-yaml`: rejected, older versions have historically allowed unsafe tags and the engine is replaceable per call.
- A Markdown AST library (remark/unified): rejected, we need only headings, fences, tags and links, and exact offsets into the original are simpler to guarantee line by line.
- Token-based chunk size: rejected for now, characters are deterministic and need no tokenizer. Embeddings (P4-11) may revisit it.
- Random ids (ULID) for chunks: rejected, ids must be identical for identical input.

## Consequences

- Frontmatter beyond the subset (nested maps, multi-line strings) is dropped with a warning, so such keys are not searchable as properties. The body is still indexed.
- Inline tag detection is a regex: `#` inside HTML, math or unusual contexts may yield a stray tag. Tags in a numeric form (`#123`) are ignored.
- Chunk ids change for later text when an edit shifts offsets; the indexer must replace a note's chunks as a set.
- Fences in nested containers beyond one blockquote or list marker, and setext headings, are not recognised.
- Notes over 1 Mi characters are indexed partially (with a warning). The read cap in the vault layer (1 MiB bytes) usually prevents this.
- Not verified: chunk sizes on the real vault (pending user item).
