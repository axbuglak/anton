import { useEffect, useRef, useState, type ReactElement } from "react";
import { Link } from "../routing/Link.js";
import { ApprovalCard, type NowMs } from "./ApprovalCard.js";
import { usePendingApprovals } from "./ApprovalsProvider.js";

/**
 * Every pending approval, from any conversation. A card stays on the page after it was decided,
 * so its outcome is read where it was asked and focus has a target that does not vanish.
 */
export function ApprovalsPage({ nowMs }: { readonly nowMs?: NowMs }): ReactElement {
  const pending = usePendingApprovals();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [seen, setSeen] = useState<readonly { id: string; conversationId: string | null }[]>([]);
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  const items = pending?.items;
  useEffect(() => {
    if (items === undefined) return;
    setSeen((previous) => {
      const fresh = items.filter((item) => !previous.some((known) => known.id === item.id));
      return fresh.length === 0
        ? previous
        : [
            ...previous,
            ...fresh.map((item) => ({ id: item.id, conversationId: item.conversationId })),
          ];
    });
  }, [items]);

  return (
    <section className="approvals" aria-labelledby="approvals-title">
      <h2 id="approvals-title" ref={headingRef} tabIndex={-1} className="memory__title">
        Pending approvals
      </h2>
      {pending?.failed === true ? (
        <p className="muted" role="status">
          Could not refresh approvals. The list may be out of date.
        </p>
      ) : null}
      {pending === null || !pending.loaded ? (
        <p className="muted">Loading…</p>
      ) : seen.length === 0 ? (
        <p className="muted">Nothing is waiting for your decision.</p>
      ) : (
        <ul className="approvals__list" aria-live="polite">
          {seen.map((item) => (
            <li key={item.id}>
              {item.conversationId === null ? null : (
                <Link to={{ kind: "conversation", id: item.conversationId }}>
                  Open conversation
                </Link>
              )}
              <ApprovalCard
                approvalId={item.id}
                onChanged={pending.refresh}
                {...(nowMs === undefined ? {} : { nowMs })}
              />
            </li>
          ))}
        </ul>
      )}
      {pending?.hasMore === true ? (
        <p className="muted">More approvals are waiting than are listed here.</p>
      ) : null}
    </section>
  );
}
