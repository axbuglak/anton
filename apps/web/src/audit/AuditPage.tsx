import { AUDIT_EVENT_TYPE_VALUES } from "@anton/shared";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { idsText, outcomeText, resourceText, safe, whenText } from "./audit-text.js";
import { useAudit } from "./use-audit.js";

const ALL_TYPES = "";

/**
 * The audit trail, read-only (P5-05, ADR-0041). One row per event: time, type, resource,
 * outcome and ids. There is nothing to edit or delete, and no metadata value that could be free
 * text is shown. Every value is plain text.
 */
export function AuditPage(): ReactElement {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [type, setType] = useState<string>(ALL_TYPES);
  const audit = useAudit(type === ALL_TYPES ? {} : { type });
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <section className="memory" aria-labelledby="audit-title">
      <h2 id="audit-title" ref={headingRef} tabIndex={-1} className="memory__title">
        Activity log
      </h2>
      <p className="muted">
        What Anton did and why: ids, hashes, statuses and reason codes only. No note, message or
        argument text is recorded.
      </p>
      <label>
        Event type{" "}
        <select
          value={type}
          onChange={(event) => {
            setType(event.target.value);
          }}
        >
          <option value={ALL_TYPES}>All events</option>
          {AUDIT_EVENT_TYPE_VALUES.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </label>
      {audit.status === "failed" ? (
        <p role="alert">
          The activity log could not be loaded.{" "}
          <button
            type="button"
            className="button"
            onClick={() => {
              audit.retry();
            }}
          >
            Try again
          </button>
        </p>
      ) : audit.status === "loading" ? (
        <p className="muted">Loading…</p>
      ) : audit.items.length === 0 ? (
        <p className="muted">Nothing has been recorded yet.</p>
      ) : (
        <table className="audit__table">
          <caption className="visually-hidden">Audit events, newest first</caption>
          <thead>
            <tr>
              <th scope="col">Time</th>
              <th scope="col">Event</th>
              <th scope="col">Who</th>
              <th scope="col">Resource</th>
              <th scope="col">Result</th>
              <th scope="col">Ids</th>
              <th scope="col">Run</th>
            </tr>
          </thead>
          <tbody>
            {audit.items.map((event) => (
              <tr key={event.id}>
                <td>{whenText(event)}</td>
                <td>{safe(event.type)}</td>
                <td>{safe(event.actor)}</td>
                <td>{resourceText(event)}</td>
                <td>{outcomeText(event)}</td>
                <td>{idsText(event)}</td>
                <td>{event.runId === null ? "" : safe(event.runId)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {audit.hasMore ? (
        <button
          type="button"
          className="button"
          disabled={audit.loadingMore}
          onClick={() => {
            audit.loadMore();
          }}
        >
          {audit.loadingMore ? "Loading…" : "Load more"}
        </button>
      ) : null}
    </section>
  );
}
