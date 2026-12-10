import type { ReactElement } from "react";
import type { ToolActivityItem, ToolActivityStatus } from "./chat-types.js";

export interface ToolActivityProps {
  readonly calls: readonly ToolActivityItem[];
}

// Text for every status, so the meaning never rests on colour or an icon alone.
const STATUS_LABEL: Record<ToolActivityStatus, string> = {
  running: "Running",
  waiting: "Waiting for your approval",
  done: "Done",
  failed: "Failed",
  rejected: "Not allowed",
};

const UNKNOWN_TOOL_LABEL = "Unknown tool";
const MS_PER_SECOND = 1000;

function formatDuration(durationMs: number): string {
  if (durationMs < MS_PER_SECOND) return `${String(durationMs)} ms`;
  return `${(durationMs / MS_PER_SECOND).toFixed(1)} s`;
}

/**
 * Previews are redacted untrusted text (tool output, model arguments). They are rendered as React
 * text children in a `<pre>`: never Markdown, never HTML.
 */
function Details({ call }: { readonly call: ToolActivityItem }): ReactElement | null {
  if (call.argumentsPreview === null && call.resultPreview === null) return null;
  return (
    <div className="tool-activity__details">
      {call.argumentsPreview !== null && (
        <>
          <p className="tool-activity__heading">Arguments</p>
          <pre className="tool-activity__preview">{call.argumentsPreview}</pre>
        </>
      )}
      {call.resultPreview !== null && (
        <>
          <p className="tool-activity__heading">Result (untrusted data)</p>
          <pre className="tool-activity__preview">{call.resultPreview}</pre>
        </>
      )}
    </div>
  );
}

function Row({ call }: { readonly call: ToolActivityItem }): ReactElement {
  const name = call.toolName ?? UNKNOWN_TOOL_LABEL;
  const summary = (
    <>
      <span className="tool-activity__name">{name}</span>
      <span className="tool-activity__status">{STATUS_LABEL[call.status]}</span>
      {call.durationMs !== null && (
        <span className="tool-activity__duration">{formatDuration(call.durationMs)}</span>
      )}
    </>
  );
  const hasDetails = call.argumentsPreview !== null || call.resultPreview !== null;
  return (
    <li className="tool-activity__row" data-status={call.status}>
      {hasDetails ? (
        <details>
          <summary aria-label={`Tool ${name}: ${STATUS_LABEL[call.status]}. Show details`}>
            {summary}
          </summary>
          <Details call={call} />
        </details>
      ) : (
        <div className="tool-activity__summary">{summary}</div>
      )}
    </li>
  );
}

/** Compact tool rows for one assistant turn. Shared by the live view and the saved history. */
export function ToolActivity({ calls }: ToolActivityProps): ReactElement | null {
  if (calls.length === 0) return null;
  return (
    <ul className="tool-activity" aria-label="Tool activity">
      {calls.map((call) => (
        <Row key={call.key} call={call} />
      ))}
    </ul>
  );
}
