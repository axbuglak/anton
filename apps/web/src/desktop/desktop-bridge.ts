// The only way the web UI reaches native desktop features (ADR-0070, ADR-0072).
// In a plain browser every call is a no-op. The macOS shell (apps/desktop) injects
// `globalThis.__ANTON_DESKTOP__` before the page loads; this file feature-detects it and
// never imports any Tauri package.

export const QUICK_INPUT_EVENT = "anton:desktop:quick-input";

export const MAX_NOTIFY_TITLE_LENGTH = 80;
export const MAX_NOTIFY_BODY_LENGTH = 200;
export const MAX_BADGE_COUNT = 999;

export interface DesktopBridge {
  /** True only inside the desktop shell. Everything below is a no-op when false. */
  isAvailable(): boolean;
  /** Show and focus the app window. Resolves false when unavailable or refused. */
  openOrFocus(): Promise<boolean>;
  /**
   * Native notification, plain text. Callers pass fixed labels or ids, never message, note,
   * tool or web text: a notification is shown outside the app and can end up in logs.
   */
  notify(title: string, body: string): Promise<boolean>;
  /** Dock badge. 0 clears it. */
  setBadge(count: number): Promise<boolean>;
  /** The tray item or global shortcut was used. Returns an unsubscribe function. */
  onQuickInput(listener: () => void): () => void;
}

/** What the shell injects. Kept tiny so the native surface stays reviewable. */
interface NativeDesktop {
  readonly openOrFocus: () => Promise<unknown>;
  readonly notify: (title: string, body: string) => Promise<unknown>;
  readonly setBadge: (count: number) => Promise<unknown>;
}

interface EventTargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

type HostLike = Partial<EventTargetLike> & { __ANTON_DESKTOP__?: unknown };

const CONTROL_CHARACTERS = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu;

/** Plain text only: control and bidi override characters removed, whitespace collapsed, capped. */
export function sanitizeNotificationText(text: string, maxLength: number): string {
  const cleaned = text.replace(CONTROL_CHARACTERS, " ").replace(/\s+/g, " ").trim();
  return Array.from(cleaned).slice(0, maxLength).join("");
}

export function clampBadge(count: number): number {
  if (!Number.isFinite(count) || count < 0) return 0;
  return Math.min(Math.floor(count), MAX_BADGE_COUNT);
}

export const noopDesktopBridge: DesktopBridge = {
  isAvailable: () => false,
  openOrFocus: () => Promise.resolve(false),
  notify: () => Promise.resolve(false),
  setBadge: () => Promise.resolve(false),
  onQuickInput: () => () => undefined,
};

function readNative(host: HostLike): NativeDesktop | null {
  const candidate = host.__ANTON_DESKTOP__;
  if (typeof candidate !== "object" || candidate === null) return null;
  const native = candidate as Record<string, unknown>;
  const complete =
    typeof native["openOrFocus"] === "function" &&
    typeof native["notify"] === "function" &&
    typeof native["setBadge"] === "function";
  return complete ? (candidate as NativeDesktop) : null;
}

async function settle(call: () => Promise<unknown>): Promise<boolean> {
  try {
    await call();
    return true;
  } catch {
    // A failed native call must never break the UI. The caller learns it through `false`.
    return false;
  }
}

export function resolveDesktopBridge(host: HostLike): DesktopBridge {
  const native = readNative(host);
  if (native === null) return noopDesktopBridge;
  return {
    isAvailable: () => true,
    openOrFocus: () => settle(() => native.openOrFocus()),
    notify: (title, body) => {
      const safeTitle = sanitizeNotificationText(title, MAX_NOTIFY_TITLE_LENGTH);
      if (safeTitle === "") return Promise.resolve(false);
      const safeBody = sanitizeNotificationText(body, MAX_NOTIFY_BODY_LENGTH);
      return settle(() => native.notify(safeTitle, safeBody));
    },
    setBadge: (count) => settle(() => native.setBadge(clampBadge(count))),
    onQuickInput: (listener) => {
      const { addEventListener, removeEventListener } = host;
      if (typeof addEventListener !== "function" || typeof removeEventListener !== "function") {
        return () => undefined;
      }
      const target = host as EventTargetLike;
      target.addEventListener(QUICK_INPUT_EVENT, listener);
      return () => {
        target.removeEventListener(QUICK_INPUT_EVENT, listener);
      };
    },
  };
}
