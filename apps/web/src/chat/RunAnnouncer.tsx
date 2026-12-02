import { useState, type ReactElement } from "react";
import type { RunStatus } from "./chat-types.js";

export interface RunAnnouncerProps {
  readonly status: RunStatus;
}

function announcementFor(status: RunStatus): string {
  switch (status) {
    case "sending":
    case "streaming":
      return "Assistant is answering";
    case "completed":
      return "Answer complete";
    case "cancelled":
      return "Answer stopped";
    case "failed":
      // The reason is in the visible alert (role="alert"), which is announced by itself:
      // repeating it here would read the same sentence twice.
      return "Answer failed";
    case "idle":
      return "";
  }
}

/**
 * Screen-reader announcements for status changes. Never announces the streaming text itself.
 * No `role="status"`: the connection indicator owns that role and tests find it by role.
 */
export function RunAnnouncer({ status }: RunAnnouncerProps): ReactElement {
  const [seen, setSeen] = useState({ status, text: "" });

  // Derived during render, keyed on the status only: sending -> streaming yields the same text, so
  // the live region does not change and nothing is announced twice. Deltas never reach this text.
  if (seen.status !== status) {
    setSeen({ status, text: announcementFor(status) });
  }

  return (
    <div className="visually-hidden" aria-live="polite" aria-atomic="true">
      {seen.text}
    </div>
  );
}
