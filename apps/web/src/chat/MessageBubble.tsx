import type { RunSourceDto } from "@anton/shared";
import { memo, type ReactElement } from "react";
import type { ChatMessage } from "./chat-types.js";
import { Markdown } from "./markdown/Markdown.js";
import { SourceChips } from "./SourceChips.js";
import { ToolActivity } from "./ToolActivity.js";

export interface MessageBubbleProps {
  readonly message: ChatMessage;
  /** What retrieval put into the context of this answer (ids and paths only). */
  readonly sources?: readonly RunSourceDto[];
}

const ROLE_LABEL = { user: "You said:", assistant: "Assistant said:" } as const;

// Shown below the bubble, on the page background, so the label never depends on the bubble colour.
const STATUS_LABEL: Partial<Record<ChatMessage["status"], string>> = {
  sending: "Sending…",
  streaming: "Answering…",
  failed: "Failed",
  cancelled: "Stopped",
};

const EMPTY_FAILED_TEXT = "No answer was produced.";

function Body({ message }: MessageBubbleProps): ReactElement | null {
  // Only the assistant's text is Markdown. The user's own text is shown exactly as typed.
  if (message.role === "user") return <p className="message__text">{message.text}</p>;
  if (message.text === "" && message.status === "failed") {
    return <p className="message__text message__text--empty">{EMPTY_FAILED_TEXT}</p>;
  }
  if (message.text === "") return null;
  return <Markdown text={message.text} />;
}

function hasBody(message: ChatMessage): boolean {
  return message.text !== "" || message.status === "failed";
}

function MessageBubbleView({ message, sources }: MessageBubbleProps): ReactElement {
  const statusLabel = STATUS_LABEL[message.status];
  return (
    <div
      className="message"
      data-role={message.role}
      data-status={message.status}
      aria-busy={message.status === "streaming" ? true : undefined}
    >
      <span className="visually-hidden">{ROLE_LABEL[message.role]}</span>
      {message.toolCalls !== undefined && <ToolActivity calls={message.toolCalls} />}
      {hasBody(message) && (
        <div className="message__bubble">
          <Body message={message} />
        </div>
      )}
      {sources !== undefined && sources.length > 0 && <SourceChips sources={sources} />}
      {statusLabel !== undefined && <p className="message__status">{statusLabel}</p>}
    </div>
  );
}

// The list re-renders on every streamed frame. Message objects are replaced only when they
// change, so memoizing on the object keeps settled bubbles (and their Markdown) out of that work.
export const MessageBubble = memo(MessageBubbleView);
