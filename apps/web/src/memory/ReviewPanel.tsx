import type { MemoryRecordDto } from "@anton/shared";
import { MAX_MEMORY_RECORD_CONTENT_CHARS } from "@anton/shared";
import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { useAnnounce } from "./announcer.js";
import { DISPLAY_LIMITS, displayText, formatTimestamp } from "./display-text.js";
import { checkMemoryDraft, MEMORY_TEXT_HELP } from "./memory-text.js";
import { REVIEW_FILTERS, STATUS_LABEL, type ReviewFilter } from "./review-state.js";
import { useReviewQueue, type ItemResult, type ReviewQueue } from "./use-review-queue.js";

const ORIGIN_LABEL: Record<MemoryRecordDto["origin"], string> = {
  direct_user_statement: "You said this",
  model_inference: "Model inference",
  imported: "Imported",
};
const CATEGORY_LABEL: Record<MemoryRecordDto["category"], string> = {
  semantic: "Fact",
  episodic: "Event",
};
const SOURCE_LABEL: Record<MemoryRecordDto["source"]["type"], string> = {
  message: "a message",
  conversation: "a conversation",
  note: "a note",
};
const DELETE_WARNING =
  "Delete this memory permanently? This cannot be undone. Conversations are not changed.";

/** The edit field. Escape and Cancel leave it, Save validates first and then asks the server. */
export function EditForm({
  memory,
  busy,
  onSave,
  onCancel,
}: {
  readonly memory: MemoryRecordDto;
  readonly busy: boolean;
  readonly onSave: (content: string) => void;
  readonly onCancel: () => void;
}): ReactElement {
  const [draft, setDraft] = useState(memory.content);
  // The text the draft started from: a reload underneath it must not silently diverge.
  const startedFromRef = useRef(memory.content);
  const changedUnderneath = memory.content !== startedFromRef.current;
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const id = useId();

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = (): void => {
    const checked = checkMemoryDraft(draft);
    if (!checked.ok) {
      setError(checked.message);
      return;
    }
    setError(null);
    onSave(checked.value);
  };

  return (
    <form
      className="memory-card__edit"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onCancel();
      }}
    >
      <label htmlFor={id} className="memory__label">
        Memory text
      </label>
      <textarea
        id={id}
        ref={inputRef}
        className="memory__input"
        rows={3}
        value={draft}
        aria-invalid={error !== null}
        aria-describedby={`${id}-help`}
        onChange={(event) => {
          setDraft(event.target.value);
        }}
      />
      <p id={`${id}-help`} className={error === null ? "muted" : "memory__error"}>
        {error ?? MEMORY_TEXT_HELP}{" "}
        <span className="muted">
          {String(Array.from(draft).length)} / {String(MAX_MEMORY_RECORD_CONTENT_CHARS)}
        </span>
      </p>
      {changedUnderneath && (
        <p className="muted" role="status">
          This memory changed; your draft is kept.
        </p>
      )}
      <div className="memory-card__actions">
        <button type="submit" className="button button--primary" disabled={busy}>
          Save
        </button>
        <button type="button" className="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

type Mode = "view" | "edit" | "confirm_delete";

function MemoryCard({
  memory,
  busy,
  note,
  queue,
  run,
}: {
  readonly memory: MemoryRecordDto;
  readonly busy: boolean;
  readonly note: string | undefined;
  readonly queue: ReviewQueue;
  /** Runs an action and arranges the focus for when this card leaves the list. */
  readonly run: (
    id: string,
    action: () => Promise<ItemResult>,
    message: string,
  ) => Promise<ItemResult>;
}): ReactElement {
  const [mode, setMode] = useState<Mode>("view");
  const editRef = useRef<HTMLButtonElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const restoreEditFocusRef = useRef(false);
  const { reviewStatus } = memory;

  useEffect(() => {
    if (mode === "confirm_delete") keepRef.current?.focus();
    if (mode === "view" && restoreEditFocusRef.current) {
      restoreEditFocusRef.current = false;
      editRef.current?.focus();
    }
  }, [mode]);

  const leaveMode = (): void => {
    restoreEditFocusRef.current = true;
    setMode("view");
  };

  return (
    <li className="memory-card" data-status={reviewStatus} aria-busy={busy}>
      {/* Trusted labels first, then the untrusted text in its own quoted block. */}
      <p className="memory-card__meta">
        <span className="memory-card__badge">{STATUS_LABEL[reviewStatus]}</span>
        <span className="memory-card__badge">{ORIGIN_LABEL[memory.origin]}</span>
        <span className="memory-card__badge">{CATEGORY_LABEL[memory.category]}</span>
      </p>
      {mode === "edit" ? (
        <EditForm
          memory={memory}
          busy={busy}
          onCancel={leaveMode}
          onSave={(content) => {
            void run(memory.id, () => queue.edit(memory.id, { content }), "Saved").then(
              (result) => {
                if (result.ok) leaveMode();
              },
            );
          }}
        />
      ) : (
        <blockquote className="untrusted-text memory-card__snippet wrap">
          <span className="visually-hidden">Memory text (untrusted): </span>
          {displayText(memory.content, DISPLAY_LIMITS.memory)}
        </blockquote>
      )}
      <p className="muted wrap">
        From {SOURCE_LABEL[memory.source.type]}
        {" · Created "}
        {formatTimestamp(memory.createdAt)}
        {" · Updated "}
        {formatTimestamp(memory.updatedAt)}
      </p>
      {note !== undefined && (
        <p className="memory__error" role="alert">
          {note}
        </p>
      )}
      {mode === "confirm_delete" ? (
        <div className="memory-card__confirm" role="group" aria-label="Confirm delete">
          <p className="memory__error">{DELETE_WARNING}</p>
          <div className="memory-card__actions">
            <button
              type="button"
              className="button button--danger"
              disabled={busy}
              onClick={() => {
                void run(memory.id, () => queue.remove(memory.id), "Deleted").then((result) => {
                  if (result.ok) setMode("view");
                });
              }}
            >
              Delete permanently
            </button>
            <button
              ref={keepRef}
              type="button"
              className="button"
              disabled={busy}
              onClick={() => {
                restoreEditFocusRef.current = false;
                setMode("view");
              }}
            >
              Keep
            </button>
          </div>
        </div>
      ) : (
        mode === "view" && (
          <div className="memory-card__actions">
            {reviewStatus !== "confirmed" && (
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() => void run(memory.id, () => queue.confirm(memory.id), "Confirmed")}
              >
                Confirm
              </button>
            )}
            {reviewStatus !== "rejected" && (
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() => void run(memory.id, () => queue.reject(memory.id), "Rejected")}
              >
                Reject
              </button>
            )}
            <button
              ref={editRef}
              type="button"
              className="button"
              disabled={busy}
              onClick={() => {
                setMode("edit");
              }}
            >
              Edit
            </button>
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() => {
                setMode("confirm_delete");
              }}
            >
              Delete
            </button>
          </div>
        )
      )}
    </li>
  );
}

function FilterTabs({
  filter,
  onChange,
}: {
  readonly filter: ReviewFilter;
  readonly onChange: (filter: ReviewFilter) => void;
}): ReactElement {
  return (
    <div className="memory-filters" role="group" aria-label="Filter memories">
      {REVIEW_FILTERS.map((option) => (
        <button
          key={option.value}
          type="button"
          className="button memory-filters__button"
          aria-pressed={filter === option.value}
          onClick={() => {
            onChange(option.value);
          }}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function ReviewPanel(): ReactElement {
  const queue = useReviewQueue();
  const { state } = queue;
  const headingId = useId();
  const announce = useAnnounce();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  // Where the focus goes when the card an action was started on leaves the list.
  const focusRef = useRef<{ readonly id: string; readonly index: number } | null>(null);

  useEffect(() => {
    const pending = focusRef.current;
    if (pending === null || state.items.some((item) => item.id === pending.id)) return;
    focusRef.current = null;
    const buttons = listRef.current?.querySelectorAll<HTMLElement>(".memory-card");
    const next = buttons?.[Math.min(pending.index, (buttons.length || 1) - 1)];
    const target = next?.querySelector<HTMLElement>("button:not(:disabled)") ?? headingRef.current;
    target?.focus();
  }, [state.items]);

  const run = async (
    id: string,
    action: () => Promise<ItemResult>,
    message: string,
  ): Promise<ItemResult> => {
    focusRef.current = { id, index: state.items.findIndex((item) => item.id === id) };
    const result = await action();
    if (result.ok)
      announce(
        result.movedTo === undefined
          ? message
          : `${message}. Moved to ${STATUS_LABEL[result.movedTo]}.`,
      );
    return result;
  };

  return (
    <section className="memory__section" aria-labelledby={headingId}>
      <h3 id={headingId} ref={headingRef} tabIndex={-1} className="memory__heading">
        Memories
      </h3>
      <p className="muted">
        Memories are short facts Anton may keep. Text from a model stays pending until you confirm
        it. All memory text is shown as plain text.
      </p>
      <FilterTabs filter={state.filter} onChange={queue.setFilter} />
      {state.load === "loading" && <p className="muted">Loading memories…</p>}
      {state.load === "error" && (
        <div role="alert">
          <p className="memory__error">{state.loadError}</p>
          <button type="button" className="button" onClick={queue.retry}>
            Try again
          </button>
        </div>
      )}
      {state.load === "ready" && (
        <>
          {state.loadError !== null && (
            <p className="memory__error" role="alert">
              {state.loadError}
            </p>
          )}
          {state.listNote !== null && <p className="muted">{state.listNote}</p>}
          {state.items.length === 0 ? (
            <p className="muted">No memories here.</p>
          ) : (
            <ul ref={listRef} className="memory-list" aria-label="Memories">
              {state.items.map((memory) => (
                <MemoryCard
                  key={memory.id}
                  memory={memory}
                  busy={state.busy.includes(memory.id)}
                  note={state.itemNotes[memory.id]}
                  queue={queue}
                  run={run}
                />
              ))}
            </ul>
          )}
          {state.nextCursor !== null && (
            <button
              type="button"
              className="button"
              disabled={state.loadingMore}
              onClick={queue.loadMore}
            >
              {state.loadingMore ? "Loading…" : "Load more"}
            </button>
          )}
        </>
      )}
    </section>
  );
}
