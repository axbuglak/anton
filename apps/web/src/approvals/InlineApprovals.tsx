import { useEffect, useState, type ReactElement } from "react";
import { ApprovalCard, type NowMs } from "./ApprovalCard.js";
import { usePendingApprovals } from "./ApprovalsProvider.js";

interface Props {
  readonly conversationId: string | null;
  /** The run paused for a decision: the list is read at once instead of at the next poll. */
  readonly awaitingApproval: boolean;
  readonly nowMs?: NowMs;
}

/**
 * The approvals of the open conversation, as cards in the chat. A card stays after the server
 * answered, so the outcome is read where the question was asked. Nothing without a provider.
 */
export function InlineApprovals({
  conversationId,
  awaitingApproval,
  nowMs,
}: Props): ReactElement | null {
  const pending = usePendingApprovals();
  const [seen, setSeen] = useState<{
    readonly conversationId: string | null;
    readonly ids: readonly string[];
  }>({
    conversationId,
    ids: [],
  });
  const refresh = pending?.refresh;

  useEffect(() => {
    if (awaitingApproval) refresh?.();
  }, [awaitingApproval, refresh]);

  const items = pending?.items;
  useEffect(() => {
    if (items === undefined) return;
    const mine = items
      .filter((item) => item.conversationId === conversationId)
      .map((item) => item.id);
    setSeen((previous) => {
      const base = previous.conversationId === conversationId ? previous.ids : [];
      const merged = [...base, ...mine.filter((id) => !base.includes(id))];
      return merged.length === base.length && previous.conversationId === conversationId
        ? previous
        : { conversationId, ids: merged };
    });
  }, [items, conversationId]);

  if (pending === null || conversationId === null) return null;
  const ids = seen.conversationId === conversationId ? seen.ids : [];
  if (ids.length === 0) return null;
  return (
    <div className="approval-inline" role="group" aria-label="Approval requests">
      {ids.map((id) => (
        <ApprovalCard
          key={id}
          approvalId={id}
          onChanged={pending.refresh}
          {...(nowMs === undefined ? {} : { nowMs })}
        />
      ))}
    </div>
  );
}
