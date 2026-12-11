import type { IntegrationDetail, IntegrationReview } from "@anton/shared";
import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { nameTailText, nameText, suspiciousText } from "./integration-text.js";
import type { IntegrationsController } from "./use-integrations.js";

type ReviewTool = IntegrationReview["tools"][number];

/** Exactly what was on screen when "Approve…" was clicked. Sent as is, never rebuilt. */
interface Captured {
  readonly toolListHash: string;
  readonly name: string;
  readonly definitionHash: string;
  readonly codes: string;
}

const HASH_PREFIX = 8;

function ReviewRow({
  integration,
  review,
  tool,
  controller,
}: {
  readonly integration: IntegrationDetail;
  readonly review: IntegrationReview;
  readonly tool: ReviewTool;
  readonly controller: IntegrationsController;
}): ReactElement {
  const [captured, setCaptured] = useState<Captured | null>(null);
  const approveRef = useRef<HTMLButtonElement>(null);
  const yesRef = useRef<HTMLButtonElement>(null);
  const flagged = tool.suspiciousCodes.length > 0;
  const busy = controller.busy !== null;
  const name = nameText(tool.name);
  const codes = tool.suspiciousCodes.join(",");
  const current = `${review.toolListHash}|${tool.definitionHash}|${codes}`;

  // Anything the user saw that changed closes the prompt: a fresh confirm is needed.
  const seen =
    captured === null
      ? null
      : `${captured.toolListHash}|${captured.definitionHash}|${captured.codes}`;
  useEffect(() => {
    if (seen !== null && seen !== current) setCaptured(null);
  }, [seen, current]);
  const confirming = captured !== null && seen === current;

  useEffect(() => {
    if (confirming) yesRef.current?.focus();
  }, [confirming]);

  const decision = {
    toolListHash: review.toolListHash,
    tools: [{ name: tool.name, definitionHash: tool.definitionHash }],
  };

  return (
    <li className="review-row" data-flagged={flagged ? "true" : "false"}>
      <span className="review-row__name">
        {name} <span className="muted">({tool.status.replace("_", " ")})</span>
      </span>
      {flagged ? (
        <ul className="review-row__codes" aria-label={`Warnings for ${name}`}>
          {tool.suspiciousCodes.map((code) => (
            <li key={code}>Warning: {suspiciousText(code)}</li>
          ))}
        </ul>
      ) : null}
      {tool.status === "approved" ? (
        <button
          type="button"
          className="button"
          aria-disabled={busy}
          aria-label={`Withdraw approval: ${name}`}
          onClick={() => {
            if (!busy) controller.revoke(integration.id, tool.name);
          }}
        >
          Withdraw approval
        </button>
      ) : null}
      {tool.status === "needs_review" ? (
        <span className="review-row__actions">
          {confirming ? (
            <>
              <span role="alert">
                {flagged ? "Approve flagged tool " : "Approve "}
                {nameTailText(captured.name)} (definition{" "}
                {captured.definitionHash.slice(0, HASH_PREFIX)})?
              </span>
              <button
                ref={yesRef}
                type="button"
                className="button"
                aria-disabled={busy}
                onClick={() => {
                  if (busy) return;
                  // The captured values, not today's props: the user decides on what they saw.
                  controller.approve(integration.id, {
                    toolListHash: captured.toolListHash,
                    tools: [{ name: captured.name, definitionHash: captured.definitionHash }],
                  });
                  setCaptured(null);
                }}
              >
                Yes, approve {nameText(captured.name)}
              </button>
              <button
                type="button"
                className="button"
                onClick={() => {
                  setCaptured(null);
                  // After the prompt is gone, so focus does not fall to the page.
                  requestAnimationFrame(() => approveRef.current?.focus());
                }}
              >
                Cancel
              </button>
            </>
          ) : (
            <>
              <button
                ref={approveRef}
                type="button"
                className="button"
                aria-disabled={busy}
                aria-label={`Approve: ${name}`}
                onClick={() => {
                  if (busy) return;
                  setCaptured({
                    toolListHash: review.toolListHash,
                    name: tool.name,
                    definitionHash: tool.definitionHash,
                    codes,
                  });
                }}
              >
                Approve…
              </button>
              <button
                type="button"
                className="button"
                aria-disabled={busy}
                aria-label={`Reject: ${name}`}
                onClick={() => {
                  if (!busy) controller.reject(integration.id, decision);
                }}
              >
                Reject
              </button>
            </>
          )}
        </span>
      ) : null}
    </li>
  );
}

/**
 * The review of an MCP server's tools (ADR-0046, ADR-0047). Names, closed warning codes and
 * statuses only: the server's descriptions are never shown here. A decision echoes the hashes
 * that were on screen when the user clicked, and any change of them closes the prompt.
 */
export function ReviewPanel({
  integration,
  review,
  controller,
}: {
  readonly integration: IntegrationDetail;
  readonly review: IntegrationReview;
  readonly controller: IntegrationsController;
}): ReactElement | null {
  const titleId = useId();
  const [bulk, setBulk] = useState<string | null>(null);
  const titleRef = useRef<HTMLParagraphElement>(null);
  const waiting = review.tools.filter((tool) => tool.status === "needs_review");
  const plainWaiting = waiting.filter((tool) => tool.suspiciousCodes.length === 0);
  const busy = controller.busy !== null;
  // The bulk prompt is tied to the list it was opened on.
  const bulkOpen = bulk !== null && bulk === review.toolListHash;
  useEffect(() => {
    if (bulk !== null && bulk !== review.toolListHash) setBulk(null);
  }, [bulk, review.toolListHash]);
  // After a decision the panel's status line takes focus, never the page.
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy) titleRef.current?.focus();
    wasBusy.current = busy;
  }, [busy]);
  if (review.tools.length === 0) return null;

  return (
    <div className="review" role="group" aria-labelledby={titleId}>
      <p id={titleId} ref={titleRef} tabIndex={-1} className="review__title">
        <strong>
          {waiting.length === 0
            ? "Tool review"
            : `${String(waiting.length)} tool${waiting.length === 1 ? "" : "s"} waiting for your review`}
        </strong>
      </p>
      {waiting.length === 0 ? null : (
        <p className="muted">
          A new or changed tool is not offered to the model until you approve it. Flagged tools must
          be approved one by one.
        </p>
      )}
      {plainWaiting.length > 1 ? (
        bulkOpen ? (
          <span>
            <span role="alert">
              Approve all {String(plainWaiting.length)} unflagged tools (list{" "}
              {review.toolListHash.slice(0, HASH_PREFIX)})?
            </span>{" "}
            <button
              type="button"
              className="button"
              aria-disabled={busy}
              autoFocus
              onClick={() => {
                if (busy) return;
                controller.approve(integration.id, { toolListHash: bulk });
                setBulk(null);
              }}
            >
              Yes, approve all {String(plainWaiting.length)}
            </button>
            <button
              type="button"
              className="button"
              onClick={() => {
                setBulk(null);
              }}
            >
              Cancel
            </button>
          </span>
        ) : (
          <button
            type="button"
            className="button"
            aria-disabled={busy}
            onClick={() => {
              if (!busy) setBulk(review.toolListHash);
            }}
          >
            Approve all {String(plainWaiting.length)} unflagged tools…
          </button>
        )
      ) : null}
      <ul className="review__list">
        {review.tools.map((tool) => (
          <ReviewRow
            key={`${tool.name}:${tool.definitionHash}`}
            integration={integration}
            review={review}
            tool={tool}
            controller={controller}
          />
        ))}
      </ul>
    </div>
  );
}
