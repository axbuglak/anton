import { MAX_MEMORY_QUERY_LENGTH } from "@anton/shared";
import { useEffect, useId, useState, type ReactElement } from "react";
import { useAnnounce } from "./announcer.js";
import { DISPLAY_LIMITS, displayText, formatTimestamp } from "./display-text.js";
import {
  useMemorySearch,
  type MemoriesOutcome,
  type NotesOutcome,
  type SearchResults,
} from "./use-memory-search.js";

const IDLE_HINT = "Type to search your notes and confirmed memories.";
const NOTE_TRUST_LABEL = "Note from your vault. Untrusted text, shown as plain text.";
const MEMORY_TRUST_LABEL = "Stored memory you confirmed. Shown as plain text.";

/** Every vault-derived value is a React text child: never HTML, never Markdown. */
function NoteResults({ notes }: { readonly notes: NotesOutcome }): ReactElement {
  if (notes.kind === "error") {
    return (
      <p className="memory__error" role="alert">
        {notes.error.message}
      </p>
    );
  }
  if (notes.hits.length === 0) return <p className="muted">No notes matched.</p>;
  return (
    <ul className="memory-list" aria-label="Note results">
      {notes.hits.map((hit) => (
        <li key={hit.chunkId} className="memory-card">
          {hit.title !== null && displayText(hit.title, DISPLAY_LIMITS.title) !== "" && (
            <p className="memory-card__title wrap">
              {displayText(hit.title, DISPLAY_LIMITS.title)}
            </p>
          )}
          <p className="memory-card__path wrap">
            <span className="memory-card__label">Path:</span>{" "}
            {displayText(hit.path, DISPLAY_LIMITS.path)}
          </p>
          {hit.headingPath !== "" && (
            <p className="muted wrap">
              <span className="memory-card__label">Section:</span>{" "}
              {displayText(hit.headingPath, DISPLAY_LIMITS.title)}
            </p>
          )}
          <blockquote className="untrusted-text memory-card__snippet wrap">
            <span className="visually-hidden">Note text (untrusted): </span>
            {displayText(hit.snippet, DISPLAY_LIMITS.snippet)}
          </blockquote>
          <p className="muted">{NOTE_TRUST_LABEL}</p>
        </li>
      ))}
    </ul>
  );
}

function MemoryResults({ memories }: { readonly memories: MemoriesOutcome }): ReactElement {
  if (memories.kind === "error") {
    return <p className="muted">Stored memories could not be searched.</p>;
  }
  return (
    <>
      {memories.matches.length === 0 ? (
        <p className="muted">No memories matched.</p>
      ) : (
        <ul className="memory-list" aria-label="Memory results">
          {memories.matches.map((memory) => (
            <li key={memory.id} className="memory-card">
              <blockquote className="untrusted-text memory-card__snippet wrap">
                <span className="visually-hidden">Memory text (untrusted): </span>
                {displayText(memory.content, DISPLAY_LIMITS.memory)}
              </blockquote>
              <p className="muted wrap">
                <span className="memory-card__label">Memory:</span>{" "}
                {displayText(memory.id, DISPLAY_LIMITS.title)}
                {" · Updated "}
                {formatTimestamp(memory.updatedAt)}
              </p>
              <p className="muted">{MEMORY_TRUST_LABEL}</p>
            </li>
          ))}
        </ul>
      )}
      {memories.truncated && (
        <p className="muted">Only the newest confirmed memories were searched.</p>
      )}
    </>
  );
}

export function SearchPanel(): ReactElement {
  const [query, setQuery] = useState("");
  const view = useMemorySearch(query);
  const announce = useAnnounce();
  const shown: SearchResults | null =
    view.status === "done" ? view : view.status === "loading" ? view.previous : null;

  // One message per finished search, never per keystroke.
  useEffect(() => {
    if (view.status !== "done") return;
    const count =
      (view.notes.kind === "ok" ? view.notes.hits.length : 0) +
      (view.memories.kind === "ok" ? view.memories.matches.length : 0);
    announce(count === 0 ? "No results" : `${String(count)} results found`);
  }, [view, announce]);
  const inputId = useId();
  const headingId = useId();

  return (
    <section className="memory__section" aria-labelledby={headingId}>
      <h3 id={headingId} className="memory__heading">
        Search
      </h3>
      <label htmlFor={inputId} className="memory__label">
        Search notes and memories
      </label>
      <input
        id={inputId}
        type="search"
        className="memory__input"
        value={query}
        maxLength={MAX_MEMORY_QUERY_LENGTH}
        autoComplete="off"
        spellCheck={false}
        aria-describedby={`${inputId}-hint`}
        onChange={(event) => {
          setQuery(event.target.value);
        }}
      />
      <p id={`${inputId}-hint`} className="muted">
        Up to {String(MAX_MEMORY_QUERY_LENGTH)} characters.
      </p>
      <div aria-busy={view.status === "loading"}>
        {view.status === "idle" && <p className="muted">{IDLE_HINT}</p>}
        {view.status === "loading" && <p className="muted">Searching…</p>}
        {shown !== null && (
          <div className={view.status === "loading" ? "memory__stale" : undefined}>
            <h4 className="memory__subheading">Notes</h4>
            <NoteResults notes={shown.notes} />
            <h4 className="memory__subheading">Memories</h4>
            <MemoryResults memories={shown.memories} />
          </div>
        )}
      </div>
    </section>
  );
}
