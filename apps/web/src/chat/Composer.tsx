import { MAX_SEND_TEXT_LENGTH } from "@anton/shared";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactElement,
  type SyntheticEvent,
} from "react";

export interface ComposerProps {
  /** A run is active: sending is disabled and Stop shows. */
  readonly busy: boolean;
  /** False while the run cannot take a message (history loading, run busy, send in flight). */
  readonly canSend: boolean;
  /** The history is loading: sending is blocked and the hint says so. */
  readonly isLoadingHistory: boolean;
  /** A run error is shown. Focus returns to the box when it clears, since its buttons vanish. */
  readonly hasRunError: boolean;
  readonly isStopping: boolean;
  readonly onSend: (text: string) => Promise<{ readonly accepted: boolean }>;
  readonly onCancel: () => void;
  /** True moves the keyboard focus into the box (a person asked for a fresh conversation). */
  readonly focusRequested?: boolean;
  /** Called once the focus request was served, so the requester can clear it. */
  readonly onFocusHandled?: () => void;
  /** Shown under the box while idle. While busy it is replaced by the busy explanation. */
  readonly hint?: string;
}

/** Show the counter once the text is this close to the limit, so it does not nag early. */
const COUNTER_THRESHOLD = 0.9;
const BUSY_HINT = "The assistant is answering. Press Stop to cancel.";
const LOADING_HINT = "Loading conversation…";
/** Browsers report this keyCode for a key press consumed by an input method editor. */
const IME_PROCESSING_KEY_CODE = 229;

function isPlainEnter(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
  if (event.key !== "Enter") return false;
  if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
  // Enter that confirms an IME composition (Japanese, Chinese, Korean, ...) must not send.
  // keyCode 229 covers browsers that clear isComposing on the confirming keydown.
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- only keyCode is reliable for IME
  return !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== IME_PROCESSING_KEY_CODE;
}

function isFocusLost(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body;
}

function pickHint(state: {
  readonly busy: boolean;
  readonly isLoadingHistory: boolean;
  readonly hint: string | undefined;
}): string | undefined {
  if (state.busy) return BUSY_HINT;
  if (state.isLoadingHistory) return LOADING_HINT;
  return state.hint;
}

export function Composer({
  busy,
  canSend: runCanSend,
  isLoadingHistory,
  hasRunError,
  isStopping,
  onSend,
  onCancel,
  focusRequested = false,
  onFocusHandled,
  hint,
}: ComposerProps): ReactElement {
  const [draft, setDraft] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const wasBusyRef = useRef(busy);
  const hadRunErrorRef = useRef(hasRunError);
  const describedById = useId();
  const counterId = useId();

  const text = draft.trim();
  // UTF-16 units, like the server's length check, so a message is never accepted here and refused there.
  const length = text.length;
  const isOverLimit = length > MAX_SEND_TEXT_LENGTH;
  const showCounter = length >= MAX_SEND_TEXT_LENGTH * COUNTER_THRESHOLD;
  const canSend = runCanSend && !busy && length > 0 && !isOverLimit;
  const shownHint = pickHint({ busy, isLoadingHistory, hint });

  // The Stop button disappears when the run ends. Without this, keyboard focus would fall to the page.
  useEffect(() => {
    const runEnded = wasBusyRef.current && !busy;
    wasBusyRef.current = busy;
    if (runEnded && isFocusLost()) textareaRef.current?.focus();
  }, [busy]);

  // Try again and Reload live in the error notice and vanish with it: focus would fall to the page.
  useEffect(() => {
    const errorCleared = hadRunErrorRef.current && !hasRunError;
    hadRunErrorRef.current = hasRunError;
    if (errorCleared && isFocusLost()) textareaRef.current?.focus();
  }, [hasRunError]);

  // Runs on mount too: a composer that was just keyed anew still serves a request made with it.
  const latestOnFocusHandled = useRef(onFocusHandled);
  useEffect(() => {
    latestOnFocusHandled.current = onFocusHandled;
  });
  useEffect(() => {
    if (!focusRequested) return;
    textareaRef.current?.focus();
    latestOnFocusHandled.current?.();
  }, [focusRequested]);

  const submit = async (): Promise<void> => {
    if (!canSend) return;
    setDraft("");
    textareaRef.current?.focus();
    const { accepted } = await onSend(text);
    const textarea = textareaRef.current;
    // Keep what the user typed meanwhile: restoring would overwrite it.
    if (accepted || textarea === null || textarea.value !== "") return;
    setDraft(text);
    textarea.focus();
  };

  const handleSubmit = (event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void submit();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (!isPlainEnter(event)) return;
    // Enter always means "send", so it never inserts a line, even when sending is not possible.
    event.preventDefault();
    void submit();
  };

  const describedBy = [
    shownHint === undefined ? null : describedById,
    showCounter ? counterId : null,
  ]
    .filter((id) => id !== null)
    .join(" ");

  return (
    <form className="composer" onSubmit={handleSubmit}>
      <textarea
        ref={textareaRef}
        className="composer__input"
        aria-label="Message"
        aria-invalid={isOverLimit}
        aria-describedby={describedBy === "" ? undefined : describedBy}
        rows={1}
        value={draft}
        onChange={(event: ChangeEvent<HTMLTextAreaElement>) => {
          setDraft(event.target.value);
        }}
        onKeyDown={handleKeyDown}
      />
      <div className="composer__footer">
        <div className="composer__notes">
          {shownHint !== undefined && (
            <p id={describedById} className="muted">
              {shownHint}
            </p>
          )}
          {showCounter && (
            <p id={counterId} className="composer__counter" data-over-limit={isOverLimit}>
              {isOverLimit
                ? `Too long: ${length.toLocaleString("en-US")} of ${MAX_SEND_TEXT_LENGTH.toLocaleString("en-US")}. Shorten the message to send it.`
                : `${length.toLocaleString("en-US")} / ${MAX_SEND_TEXT_LENGTH.toLocaleString("en-US")}`}
            </p>
          )}
        </div>
        <div className="composer__actions">
          <button type="submit" className="button button--primary" disabled={!canSend}>
            Send
          </button>
          {busy && (
            <button type="button" className="button" disabled={isStopping} onClick={onCancel}>
              {isStopping ? "Stopping…" : "Stop"}
            </button>
          )}
        </div>
      </div>
    </form>
  );
}
