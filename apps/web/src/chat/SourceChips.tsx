import type { RunSourceDto } from "@anton/shared";
import type { ReactElement } from "react";
import { DISPLAY_LIMITS, displayText } from "../memory/display-text.js";

const TYPE_LABEL: Record<RunSourceDto["type"], string> = {
  note: "Note",
  memory: "Memory",
};

/**
 * "Used:" row under an answer. `ref` is a vault path or a memory id, so it is data: a React text
 * child with wrapping, never a link target and never Markdown.
 */
export function SourceChips({
  sources,
}: {
  readonly sources: readonly RunSourceDto[];
}): ReactElement {
  return (
    <div className="source-chips">
      <span className="source-chips__label">Used:</span>
      <ul className="source-chips__list" aria-label="Sources used for this answer">
        {sources.map((source, index) => (
          <li key={`${source.type}-${source.ref}-${String(index)}`} className="source-chip">
            <span className="source-chip__type">{TYPE_LABEL[source.type]}</span>{" "}
            <span className="source-chip__ref untrusted-text wrap">
              {displayText(source.ref, DISPLAY_LIMITS.path)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
