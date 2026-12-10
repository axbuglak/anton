import { ApiError } from "@anton/api-client";
import type { ApprovalDetail } from "@anton/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { useApiClient } from "../app/ApiProvider.js";

export type CardState =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "gone" }
  /** `note` is a fixed text after a failed decision: the buttons still work. */
  | { readonly kind: "ready"; readonly detail: ApprovalDetail; readonly note?: string }
  /** Set only after the server answered the decision. */
  | {
      readonly kind: "decided";
      readonly detail: ApprovalDetail;
      readonly status: "approved" | "rejected";
    }
  | { readonly kind: "refused"; readonly detail: ApprovalDetail; readonly reason: RefusalReason };

export type RefusalReason = "stale" | "expired" | "hash_mismatch" | "not_reviewable";

export const RETRY_NOTE = "The decision could not be sent. Nothing was changed: try again.";

export interface ApprovalController {
  readonly state: CardState;
  readonly inFlight: boolean;
  readonly approve: () => void;
  readonly reject: () => void;
  /** Loads the detail again (after a failed load, or to see a change made elsewhere). */
  readonly reload: () => void;
}

/** Only a definite refusal by the server ends the card. Anything else may be retried. */
function reasonOf(error: unknown): RefusalReason | "gone" | "retry" {
  if (!(error instanceof ApiError)) return "retry";
  if (error.status === 404) return "gone";
  if (error.code === "approval_expired") return "expired";
  if (error.code === "approval_hash_mismatch") return "hash_mismatch";
  if (error.code === "approval_stale") return "stale";
  if (error.code === "approval_not_reviewable") return "not_reviewable";
  return "retry";
}

/**
 * Loads one approval and takes the decision. No optimistic update: the card changes only from a
 * server answer. One request at a time, guarded synchronously so a double click sends one.
 */
export function useApproval(approvalId: string, onChanged: () => void): ApprovalController {
  const api = useApiClient();
  const [state, setState] = useState<CardState>({ kind: "loading" });
  const [inFlight, setInFlight] = useState(false);
  const [loadCount, setLoadCount] = useState(0);
  const busyRef = useRef(false);
  const onChangedRef = useRef(onChanged);
  useEffect(() => {
    onChangedRef.current = onChanged;
  });

  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: "loading" });
    api
      .getApproval(approvalId, { signal: controller.signal })
      .then((detail) => {
        if (!controller.signal.aborted) setState({ kind: "ready", detail });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({ kind: error instanceof ApiError && error.status === 404 ? "gone" : "failed" });
      });
    return () => {
      controller.abort();
    };
  }, [api, approvalId, loadCount]);

  const decide = useCallback(
    (decision: "approve" | "reject"): void => {
      if (busyRef.current || state.kind !== "ready") return;
      const { detail } = state;
      busyRef.current = true;
      setInFlight(true);
      const request =
        decision === "approve"
          ? api.approve(approvalId, { argumentsHash: detail.argumentsHash })
          : api.reject(approvalId);
      request
        .then((result) => {
          setState({ kind: "decided", detail, status: result.status });
        })
        .catch((error: unknown) => {
          const reason = reasonOf(error);
          if (reason === "gone") {
            setState({ kind: "gone" });
          } else if (reason === "retry") {
            setState({ kind: "ready", detail, note: RETRY_NOTE });
          } else {
            setState({ kind: "refused", detail, reason });
            // A refusal means the server's view differs: read it again, so a decision made in
            // another tab shows its closed state.
            api
              .getApproval(approvalId)
              .then((fresh) => {
                setState((current) =>
                  current.kind === "refused" ? { ...current, detail: fresh } : current,
                );
              })
              .catch(() => undefined);
          }
        })
        .finally(() => {
          busyRef.current = false;
          setInFlight(false);
          onChangedRef.current();
        });
    },
    [api, approvalId, state],
  );

  return {
    state,
    inFlight,
    approve: () => {
      decide("approve");
    },
    reject: () => {
      decide("reject");
    },
    reload: () => {
      setLoadCount((count) => count + 1);
    },
  };
}
