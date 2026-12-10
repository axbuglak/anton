import type { SessionDto } from "@anton/shared";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { useApiClient } from "../app/ApiProvider.js";
import { DISPLAY_LIMITS, displayText, formatTimestamp } from "../memory/display-text.js";

type Load =
  | { readonly status: "loading" }
  | { readonly status: "failed" }
  | { readonly status: "ready"; readonly items: readonly SessionDto[] };

/**
 * The signed-in sessions, plain text only (a label is chosen by a client). Revoking and logging
 * out wait for the server: nothing changes on screen until it has answered, then the list is
 * read again. The current session is marked, and revoking it logs this browser out.
 */
export function SessionsPage(): ReactElement {
  const api = useApiClient();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const refresh = useCallback(() => {
    api
      .listSessions()
      .then((list) => {
        setLoad({ status: "ready", items: list.items });
      })
      .catch(() => {
        setLoad({ status: "failed" });
      });
  }, [api]);

  useEffect(() => {
    headingRef.current?.focus();
    refresh();
  }, [refresh]);

  function run(id: string, action: () => Promise<unknown>): void {
    setBusyId(id);
    setProblem(null);
    action()
      .then(() => {
        setBusyId(null);
        refresh();
      })
      .catch(() => {
        setBusyId(null);
        setProblem("That did not work. Try again.");
      });
  }

  return (
    <section className="memory" aria-labelledby="sessions-title">
      <h2 id="sessions-title" ref={headingRef} tabIndex={-1} className="memory__title">
        Sessions
      </h2>
      <p className="muted">Browsers and clients signed in to this server.</p>
      {problem === null ? null : <p role="alert">{problem}</p>}
      {load.status === "failed" ? (
        <p role="alert">
          The sessions could not be loaded.{" "}
          <button type="button" className="button" onClick={refresh}>
            Try again
          </button>
        </p>
      ) : load.status === "loading" ? (
        <p className="muted">Loading…</p>
      ) : (
        <ul className="sessions__list">
          {load.items.map((session) => (
            <li key={session.id}>
              <strong>{displayText(session.label, DISPLAY_LIMITS.path)}</strong>
              {session.current ? <span> (this session)</span> : null}
              <span className="muted">
                {" "}
                {session.kind}, started {formatTimestamp(session.createdAt)}, last seen{" "}
                {formatTimestamp(session.lastSeenAt)}, expires {formatTimestamp(session.expiresAt)}
              </span>{" "}
              <button
                type="button"
                className="button"
                disabled={busyId !== null}
                onClick={() => {
                  run(session.id, () =>
                    session.current ? api.logout() : api.revokeSession(session.id),
                  );
                }}
              >
                {session.current ? "Log out" : "Revoke"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
