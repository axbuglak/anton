import { useEffect, useId, useState, type ReactElement } from "react";
import { useAnnounce } from "./announcer.js";
import { formatTimestamp } from "./display-text.js";
import { ERROR_CODE_TEXT, TRIGGER_TEXT, WATCHER_TEXT } from "./status-text.js";
import { useIndexStatus, type ReindexNotice } from "./use-index-status.js";

const FORCE_WARNING =
  "Force reindex re-reads every note. If the vault is empty or missing right now, this would purge the whole index. Continue only if that is what you want.";

function NoticeView({ notice }: { readonly notice: ReindexNotice }): ReactElement | null {
  switch (notice.kind) {
    case "none":
      return null;
    case "already_running":
      return (
        <p className="muted">
          A reindex is already running. The numbers refresh while it finishes.
        </p>
      );
    case "still_running":
      return <p className="muted">Still running; refresh to check again.</p>;
    case "error":
      return (
        <p className="memory__error" role="alert">
          {notice.message}
        </p>
      );
    case "completed": {
      const { result } = notice;
      return (
        <div>
          <p className="muted">
            Reindex finished: {String(result.indexed)} indexed, {String(result.unchanged)}{" "}
            unchanged, {String(result.removed)} removed, {String(result.failed)} failed.
          </p>
          {result.skippedDeletion && (
            <p className="memory__error">
              Removing notes from the index was skipped because the vault looked empty. Use force
              reindex if you really emptied it.
            </p>
          )}
        </div>
      );
    }
  }
}

export function StatusPanel(): ReactElement {
  const { state, refresh, reindex } = useIndexStatus();
  const [confirmingForce, setConfirmingForce] = useState(false);
  const headingId = useId();
  const announce = useAnnounce();
  const { status } = state;
  const { notice } = state;

  // One message per finished reindex. Polls never announce.
  useEffect(() => {
    if (notice.kind === "completed") {
      announce(
        `Reindex finished: ${String(notice.result.indexed)} indexed, ${String(notice.result.removed)} removed`,
      );
    }
  }, [notice, announce]);

  return (
    <section className="memory__section" aria-labelledby={headingId}>
      <h3 id={headingId} className="memory__heading">
        Index status
      </h3>
      {state.load === "loading" && <p className="muted">Loading status…</p>}
      {state.load === "disabled" && <p className="muted">{state.message}</p>}
      {state.load === "error" && (
        <div role="alert">
          <p className="memory__error">{state.message}</p>
          <button type="button" className="button" onClick={refresh}>
            Try again
          </button>
        </div>
      )}
      {status !== null && state.load !== "disabled" && (
        <dl className="memory-status">
          <dt>Notes indexed</dt>
          <dd>{String(status.notes.indexed)}</dd>
          <dt>Notes that failed</dt>
          <dd>{String(status.notes.failed)}</dd>
          <dt>Chunks</dt>
          <dd>{String(status.chunks)}</dd>
          <dt>Watcher</dt>
          <dd>{WATCHER_TEXT[status.watcher]}</dd>
          <dt>Last run</dt>
          <dd>
            {status.lastRun === null ? (
              "No run yet."
            ) : (
              <>
                {status.lastRun.outcome === "completed" ? "Completed" : "Failed"}{" "}
                {TRIGGER_TEXT[status.lastRun.trigger]}, {formatTimestamp(status.lastRun.finishedAt)}
                .
                {status.lastRun.outcome === "completed" && (
                  <>
                    {" "}
                    {String(status.lastRun.indexed ?? 0)} indexed,{" "}
                    {String(status.lastRun.unchanged ?? 0)} unchanged,{" "}
                    {String(status.lastRun.removed ?? 0)} removed,{" "}
                    {String(status.lastRun.failed ?? 0)} failed.
                  </>
                )}
                {status.lastRun.errorCode !== undefined && (
                  <> {ERROR_CODE_TEXT[status.lastRun.errorCode]}</>
                )}
                {status.lastRun.skippedDeletion === true && (
                  <> Removing notes was skipped because the vault looked empty.</>
                )}
              </>
            )}
          </dd>
        </dl>
      )}
      {status !== null && state.load !== "disabled" && status.recentErrors.length > 0 && (
        <>
          <h4 className="memory__subheading">Recent problems</h4>
          <ul className="memory-errors">
            {status.recentErrors.map((entry, index) => (
              <li key={`${entry.code}-${entry.at}-${String(index)}`}>
                {ERROR_CODE_TEXT[entry.code]}{" "}
                <span className="muted">{formatTimestamp(entry.at)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {state.load !== "disabled" && state.load !== "loading" && (
        <div className="memory-card__actions">
          <button
            type="button"
            className="button button--primary"
            disabled={state.reindexing}
            onClick={() => {
              reindex(false);
            }}
          >
            {state.reindexing ? "Reindexing…" : "Reindex"}
          </button>
          <button
            type="button"
            className="button"
            disabled={state.reindexing}
            aria-expanded={confirmingForce}
            onClick={() => {
              setConfirmingForce((open) => !open);
            }}
          >
            Force reindex…
          </button>
        </div>
      )}
      {confirmingForce && (
        <div className="memory-card__confirm" role="group" aria-label="Confirm force reindex">
          <p className="memory__error">{FORCE_WARNING}</p>
          <div className="memory-card__actions">
            <button
              type="button"
              className="button button--danger"
              disabled={state.reindexing}
              onClick={() => {
                setConfirmingForce(false);
                reindex(true);
              }}
            >
              Force reindex
            </button>
            <button
              type="button"
              className="button"
              onClick={() => {
                setConfirmingForce(false);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      <NoticeView notice={state.notice} />
      {state.notice.kind === "still_running" && (
        <button type="button" className="button" onClick={refresh}>
          Refresh status
        </button>
      )}
    </section>
  );
}
