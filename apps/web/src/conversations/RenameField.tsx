import { MAX_REQUEST_TITLE_LENGTH } from "@anton/shared";
import { useEffect, useRef, type FocusEvent, type KeyboardEvent, type ReactElement } from "react";

export type RenameOutcome =
  { readonly kind: "commit"; readonly title: string } | { readonly kind: "cancel" };

export interface RenameFieldProps {
  readonly initialTitle: string;
  /**
   * Called once. `returnFocus` is false for a blur: the user already moved on, so focus must not
   * be pulled back to the row.
   */
  readonly onFinish: (outcome: RenameOutcome, returnFocus: boolean) => void;
}

/** Browsers report this keyCode for a key press consumed by an input method editor. */
const IME_PROCESSING_KEY_CODE = 229;

function isImeKey(event: KeyboardEvent<HTMLInputElement>): boolean {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- only keyCode is reliable for IME
  return event.nativeEvent.isComposing || event.nativeEvent.keyCode === IME_PROCESSING_KEY_CODE;
}

/** An empty or unchanged title is not worth a request: it silently cancels. */
function decideOutcome(rawValue: string, initialTitle: string): RenameOutcome {
  const title = rawValue.trim();
  if (title === "" || title === initialTitle.trim()) return { kind: "cancel" };
  return { kind: "commit", title };
}

/** Inline title editor. Enter or blur commits, Escape cancels. */
export function RenameField({ initialTitle, onFinish }: RenameFieldProps): ReactElement {
  const inputRef = useRef<HTMLInputElement>(null);
  // Removing a focused input can fire blur after Enter or Escape already finished the edit.
  const finishedRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const finish = (outcome: RenameOutcome, returnFocus: boolean): void => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    onFinish(outcome, returnFocus);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isImeKey(event)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      finish(decideOutcome(event.currentTarget.value, initialTitle), true);
    } else if (event.key === "Escape") {
      // Handled here, so the shell does not also close the sidebar drawer.
      event.preventDefault();
      finish({ kind: "cancel" }, true);
    }
  };

  const handleBlur = (event: FocusEvent<HTMLInputElement>): void => {
    finish(decideOutcome(event.currentTarget.value, initialTitle), false);
  };

  return (
    <input
      ref={inputRef}
      className="conversation-item__rename"
      type="text"
      aria-label="Conversation title"
      defaultValue={initialTitle}
      maxLength={MAX_REQUEST_TITLE_LENGTH}
      onFocus={(event) => {
        event.currentTarget.select();
      }}
      onKeyDown={handleKeyDown}
      onBlur={handleBlur}
    />
  );
}
