import { pushSubscriptionRequestSchema, type PushSubscriptionRequest } from "@anton/shared";

// The browser side of Web Push (P9-03, ADR-0055), behind a small port so a test never touches a
// real push service. Nothing here sends on its own: the permission prompt and the subscription
// happen only when the user clicks.

export type PushPermission = "default" | "granted" | "denied";

export interface PushEnv {
  /** Service worker, PushManager and Notification all exist. */
  readonly supported: boolean;
  permission(): PushPermission;
  requestPermission(): Promise<PushPermission>;
  /** The existing subscription of this device, if any. */
  current(): Promise<unknown>;
  subscribe(applicationServerKey: Uint8Array): Promise<unknown>;
  /** Ends the browser subscription. False when there was none. */
  unsubscribe(): Promise<boolean>;
}

export type PushStatus =
  | "unsupported"
  | "needs_install"
  | "server_off"
  | "blocked"
  | "off"
  | "on";

const IOS_PATTERN = /iPhone|iPad|iPod/;

/** iOS delivers Web Push only to an app added to the Home Screen. */
export function needsInstalledApp(userAgent: string, standalone: boolean): boolean {
  return IOS_PATTERN.test(userAgent) && !standalone;
}

export function decodeApplicationServerKey(publicKey: string): Uint8Array {
  const padded = publicKey.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** The browser's JSON form, validated: anything unexpected is refused, never sent on. */
export function toSubscriptionRequest(subscription: unknown): PushSubscriptionRequest | null {
  const json =
    typeof subscription === "object" && subscription !== null && "toJSON" in subscription
      ? (subscription as { toJSON: () => unknown }).toJSON()
      : subscription;
  const parsed = pushSubscriptionRequestSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export function pushStatusOf(input: {
  readonly env: PushEnv;
  readonly serverEnabled: boolean | null;
  readonly installRequired: boolean;
  readonly subscribed: boolean;
}): PushStatus {
  if (input.installRequired) return "needs_install";
  if (!input.env.supported) return "unsupported";
  if (input.serverEnabled === false) return "server_off";
  if (input.env.permission() === "denied") return "blocked";
  return input.subscribed && input.env.permission() === "granted" ? "on" : "off";
}

export function createBrowserPushEnv(): PushEnv {
  const supported =
    typeof globalThis.navigator !== "undefined" &&
    "serviceWorker" in globalThis.navigator &&
    "PushManager" in globalThis &&
    "Notification" in globalThis;
  const manager = async (): Promise<PushManager> =>
    (await globalThis.navigator.serviceWorker.ready).pushManager;
  return {
    supported,
    permission: () => (supported ? globalThis.Notification.permission : "denied"),
    requestPermission: () => globalThis.Notification.requestPermission(),
    current: async () => (await manager()).getSubscription(),
    subscribe: async (key) =>
      (await manager()).subscribe({
        userVisibleOnly: true,
        applicationServerKey: key as BufferSource,
      }),
    unsubscribe: async () => {
      const subscription = await (await manager()).getSubscription();
      return subscription === null ? false : subscription.unsubscribe();
    },
  };
}
