import type { ReactElement } from "react";
import { Link } from "../routing/Link.js";
import { useRoute } from "../routing/RouterProvider.js";
import { usePendingApprovals } from "./ApprovalsProvider.js";

/** A header link to the approvals list with the number of pending ones. Count comes from the server. */
export function ApprovalBadge(): ReactElement | null {
  const pending = usePendingApprovals();
  const { route } = useRoute();
  if (pending === null) return null;
  const count = pending.items.filter((item) => !item.overdue).length;
  return (
    <>
      <Link
        to={{ kind: "approvals" }}
        className="button shell__link"
        aria-current={route.kind === "approvals" ? "page" : undefined}
      >
        Approvals
        {count > 0 ? (
          <span className="approval-badge">
            <span aria-hidden="true">{count}</span>
            <span className="visually-hidden">{` (${String(count)} pending)`}</span>
          </span>
        ) : null}
      </Link>
      <span className="visually-hidden" aria-live="polite">
        {pending.loaded && count > 0 ? `${String(count)} approvals waiting` : ""}
      </span>
      {pending.failed ? (
        <span className="muted" aria-live="polite">
          Could not refresh approvals.
        </span>
      ) : null}
    </>
  );
}
