import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { formatTimestamp } from "../memory/display-text.js";
import { argumentsText, formatCountdown, summaryText, toolNameText } from "./approval-text.js";
import { useApproval, type RefusalReason } from "./use-approval.js";

export type NowMs = () => number;
const COUNTDOWN_TICK_MS = 1000;

const REFUSAL_TEXT: Record<RefusalReason, string> = {
  stale: "This approval was already decided or is no longer waiting. Nothing was changed.",
  expired: "This approval has expired. Nothing was done.",
  hash_mismatch:
    "The request changed since you looked at it. Nothing was done: reload to review it again.",
  not_reviewable:
    "The full request could not be verified, so it cannot be approved. Nothing was done. You can reject it.",
};

const ARGUMENT_NOTES = {
  not_shown: "The arguments are shown only while the approval is waiting.",
  unavailable: "The exact arguments could not be loaded. Approving is not offered without them.",
  mismatch:
    "The stored call does not match this approval. The arguments are not shown and approving is not offered.",
} as const;

/** The clock is injected, so a test drives the countdown without waiting. */
function useNow(nowMs: NowMs, active: boolean): number {
  const [now, setNow] = useState(nowMs);
  useEffect(() => {
    if (!active) return;
    setNow(nowMs());
    const timer = setInterval(() => {
      setNow(nowMs());
    }, COUNTDOWN_TICK_MS);
    return () => {
      clearInterval(timer);
    };
  }, [nowMs, active]);
  return now;
}

interface Props {
  readonly approvalId: string;
  readonly onChanged: () => void;
  readonly nowMs?: NowMs;
}

/**
 * What Anton wants to do, from the server: the display name, risk, summary, the exact arguments
 * and the hash. All of it is plain text in a separated block. Approve is never focused on its own.
 */
export function ApprovalCard({ approvalId, onChanged, nowMs = Date.now }: Props): ReactElement {
  const { state, inFlight, approve, reject, reload } = useApproval(approvalId, onChanged);
  const titleId = useId();
  const resultRef = useRef<HTMLParagraphElement>(null);
  const expiredRef = useRef<HTMLParagraphElement>(null);
  const decidable = state.kind === "ready";
  const now = useNow(nowMs, decidable);

  // After a decision the buttons disappear: focus moves to the outcome, never to the page.
  const outcome = state.kind === "decided" || state.kind === "refused";
  useEffect(() => {
    if (outcome) resultRef.current?.focus();
  }, [outcome]);

  // The buttons vanish when the countdown ends: a focused one would drop focus to the page.
  const expiredNow = decidable && formatCountdown(state.detail.expiresAt, now) === null;
  useEffect(() => {
    if (expiredNow) expiredRef.current?.focus();
  }, [expiredNow]);

  if (state.kind === "loading") {
    return (
      <section className="approval-card" aria-busy="true" aria-label="Approval request">
        <p className="muted">Loading the approval request…</p>
      </section>
    );
  }
  if (state.kind === "gone" || state.kind === "failed") {
    return (
      <section className="approval-card" aria-label="Approval request">
        <p role="alert">
          {state.kind === "gone"
            ? "This approval no longer exists. Nothing was done."
            : "The approval request could not be loaded."}
        </p>
        {state.kind === "failed" ? (
          <button type="button" className="button" onClick={reload}>
            Try again
          </button>
        ) : null}
      </section>
    );
  }

  const { detail } = state;
  const countdown = decidable ? formatCountdown(detail.expiresAt, now) : null;
  const overdue = decidable && countdown === null;
  const shown = detail.arguments.state === "shown";
  const truncated = detail.arguments.state === "shown" && detail.arguments.truncated;
  // Approving needs the whole request on screen: a shortened or unverified one can only be rejected.
  const canApprove = decidable && detail.status === "pending" && !overdue && shown && !truncated;
  const canReject = decidable && detail.status === "pending" && !overdue;
  const destructive = detail.risk !== "low";
  const closedStatus = detail.status !== "pending" ? detail.status : null;
  const note = state.kind === "ready" ? state.note : undefined;

  return (
    <section
      className="approval-card"
      aria-labelledby={titleId}
      data-risk={detail.risk}
      data-state={state.kind}
    >
      <p id={titleId} className="approval-card__title">
        <strong>Anton asks to run: {toolNameText(detail.toolName)}</strong>
      </p>
      <p className="approval-card__meta">
        Risk: {detail.risk}
        {countdown === null ? "" : ` · expires in ${countdown}`}
        {` · ${formatTimestamp(detail.expiresAt)}`}
      </p>
      <p className="approval-card__summary">{summaryText(detail.summary)}</p>

      {detail.arguments.state === "shown" ? (
        <div className="approval-card__arguments">
          <p className="approval-card__label" id={`${titleId}-args`}>
            Exact arguments (plain text)
          </p>
          <pre role="region" aria-labelledby={`${titleId}-args`} tabIndex={0}>
            {argumentsText(detail.arguments.text)}
          </pre>
          {detail.arguments.truncated ? (
            <p className="muted">
              Shortened for display, so it cannot be approved. You can reject it.
            </p>
          ) : null}
        </div>
      ) : (
        <p className="muted">{ARGUMENT_NOTES[detail.arguments.state]}</p>
      )}

      <details className="approval-card__hash">
        <summary>Show the full hash</summary>
        <code>{detail.argumentsHash}</code>
      </details>

      {closedStatus !== null ? (
        <p className="muted">This approval is {closedStatus}. No action is possible.</p>
      ) : null}
      {overdue ? (
        <p ref={expiredRef} tabIndex={-1} role="status">
          This approval has expired. No action is possible.
        </p>
      ) : null}
      {note === undefined ? null : <p role="alert">{note}</p>}
      {state.kind === "decided" ? (
        <p ref={resultRef} tabIndex={-1} role="status">
          {state.status === "approved"
            ? "Approved. Anton continues."
            : "Rejected. Anton was told you declined."}
        </p>
      ) : null}
      {state.kind === "refused" ? (
        <p ref={resultRef} tabIndex={-1} role="alert">
          {REFUSAL_TEXT[state.reason]}
        </p>
      ) : null}

      {canReject ? (
        <div className="approval-card__actions">
          {canApprove ? (
            <button
              type="button"
              className={destructive ? "button button--danger" : "button"}
              disabled={inFlight}
              onClick={approve}
            >
              Approve
            </button>
          ) : null}
          <button type="button" className="button" disabled={inFlight} onClick={reject}>
            Reject
          </button>
        </div>
      ) : null}
    </section>
  );
}
