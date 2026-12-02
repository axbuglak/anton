import { useId, type ReactElement } from "react";
import type { ChatError } from "./chat-types.js";

export interface RunNoticeProps {
  readonly error: ChatError | null;
  readonly isReconnecting: boolean;
  readonly canRetry: boolean;
  readonly onRetry: () => void;
  readonly onReload: () => void;
}

const RETRY_HELP = "Sends your message again.";

/** Visible error and recovery actions. Screen-reader announcements of a run's end are RunAnnouncer's job. */
export function RunNotice({
  error,
  isReconnecting,
  canRetry,
  onRetry,
  onReload,
}: RunNoticeProps): ReactElement | null {
  const retryHelpId = useId();

  if (error === null) {
    if (!isReconnecting) return null;
    // Plain text on purpose: a live region here would repeat what the page already says.
    return <p className="run-notice run-notice--info">Reconnecting…</p>;
  }

  // A lost stream (or a failed reload) cannot be retried: the message may already have been
  // answered, and sending it again would duplicate it. Reloading shows what the server has.
  const isStreamLost = error.reloadable === true || error.code === "connection_lost";
  const showRetry = canRetry && !isStreamLost;

  return (
    <div className="run-notice run-notice--error" role="alert">
      <p className="run-notice__message">{error.message}</p>
      <div className="run-notice__actions">
        {showRetry && (
          <>
            <button
              type="button"
              className="button"
              aria-describedby={retryHelpId}
              onClick={onRetry}
            >
              Try again
            </button>
            <span id={retryHelpId} className="muted">
              {RETRY_HELP}
            </span>
          </>
        )}
        {isStreamLost && (
          <button type="button" className="button" onClick={onReload}>
            Reload
          </button>
        )}
      </div>
    </div>
  );
}
