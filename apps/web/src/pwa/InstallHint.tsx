import { useEffect, useState, type ReactElement } from "react";
import { INSTALL_HINT_TEXT, installHint } from "./install-hint.js";

const DISMISS_KEY = "anton.installHint.dismissed";

interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
}

// Storage can be blocked or throw (private windows): the hint then simply shows again.
function readDismissed(): boolean {
  try {
    return globalThis.localStorage.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

function writeDismissed(): void {
  try {
    globalThis.localStorage.setItem(DISMISS_KEY, "1");
  } catch {
    // Nothing to do: it is only a convenience.
  }
}

function isStandalone(): boolean {
  const iosStandalone = (globalThis.navigator as Navigator & { standalone?: boolean }).standalone;
  const displayMode =
    typeof globalThis.matchMedia === "function" &&
    globalThis.matchMedia("(display-mode: standalone)").matches;
  return iosStandalone === true || displayMode;
}

/** A dismissible, plain-text install suggestion. It holds no data and sends nothing. */
export function InstallHint(): ReactElement | null {
  const [dismissed, setDismissed] = useState(readDismissed);
  const [promptEvent, setPromptEvent] = useState<InstallPromptEvent | null>(null);

  useEffect(() => {
    const onPrompt = (event: Event): void => {
      event.preventDefault();
      setPromptEvent(event as InstallPromptEvent);
    };
    globalThis.addEventListener("beforeinstallprompt", onPrompt);
    return () => {
      globalThis.removeEventListener("beforeinstallprompt", onPrompt);
    };
  }, []);

  const hint = installHint({
    userAgent: globalThis.navigator.userAgent,
    standalone: isStandalone(),
    dismissed,
    canPrompt: promptEvent !== null,
  });
  if (hint === null) return null;

  const dismiss = (): void => {
    writeDismissed();
    setDismissed(true);
  };

  return (
    <div className="install-hint">
      <p className="install-hint__text">{INSTALL_HINT_TEXT[hint]}</p>
      {hint === "prompt" ? (
        <button
          type="button"
          className="button"
          onClick={() => {
            void promptEvent?.prompt();
            dismiss();
          }}
        >
          Install
        </button>
      ) : null}
      <button type="button" className="button" onClick={dismiss}>
        Not now
      </button>
    </div>
  );
}
