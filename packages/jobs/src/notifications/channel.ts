import type { Notification } from "@anton/domain";

/** `created` is a new record. `updated` is a repeat that raised the count of an unread one. */
export type NotificationChange = "created" | "updated";

/**
 * One way to reach the user (Strategy). A channel only ever sees the finished, capped record, so
 * it cannot widen what a notification carries. `interruptive` channels (a push, a message) are
 * held back during quiet hours; the in-app list is not, because it only shows when opened.
 * A later channel (Telegram P7-07, Web Push P9-03) implements this and ignores `updated`.
 */
export interface NotificationChannel {
  readonly id: string;
  readonly interruptive: boolean;
  /** May throw or reject: the service reports it and keeps going. The record is already stored. */
  deliver(notification: Notification, change: NotificationChange): void | Promise<void>;
}

export interface InAppEvent {
  readonly notification: Notification;
  readonly change: NotificationChange;
}

export type InAppListener = (event: InAppEvent) => void;

export interface InAppChannel {
  readonly channel: NotificationChannel;
  /** For the SSE route. Returns the unsubscribe function. */
  subscribe(listener: InAppListener): () => void;
}

/**
 * The in-app channel: a bounded in-process fan-out to open event streams. It holds nothing, so a
 * client that is not connected finds the notification in the unread list instead. It is separate
 * from the per-run event bus (ADR-0014): different consumers and lifetimes.
 */
export function createInAppChannel(): InAppChannel {
  const listeners = new Set<InAppListener>();
  return {
    channel: {
      id: "in_app",
      interruptive: false,
      deliver: (notification, change) => {
        for (const listener of [...listeners]) {
          try {
            listener({ notification, change });
          } catch {
            // One broken stream must not stop the others. It closes itself on its own error.
          }
        }
      },
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
