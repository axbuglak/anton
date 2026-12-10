import { useCallback, useEffect, useState, type ReactElement } from "react";
import { useApiClient } from "../app/ApiProvider.js";
import {
  createBrowserPushEnv,
  decodeApplicationServerKey,
  needsInstalledApp,
  pushStatusOf,
  toSubscriptionRequest,
  type PushEnv,
  type PushStatus,
} from "./push-client.js";

const STORAGE_KEY = "anton.push.subscriptionId";

// Storage can be blocked: the id is only a convenience for removing the server row on opt-out.
// A row that is never removed is cleaned up when the push service reports it gone.
function readStoredId(): string | null {
  try {
    return globalThis.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}
function writeStoredId(id: string | null): void {
  try {
    if (id === null) globalThis.localStorage.removeItem(STORAGE_KEY);
    else globalThis.localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Nothing to do.
  }
}

function isStandalone(): boolean {
  const ios = (globalThis.navigator as Navigator & { standalone?: boolean }).standalone;
  const display =
    typeof globalThis.matchMedia === "function" &&
    globalThis.matchMedia("(display-mode: standalone)").matches;
  return ios === true || display;
}

const STATUS_TEXT: Readonly<Record<PushStatus, string>> = {
  unsupported: "This browser cannot receive push notifications.",
  needs_install:
    "On iPhone and iPad, add Anton to the Home Screen first (Share, then Add to Home Screen), then open it from there and enable push.",
  server_off: "Push is not set up on your Anton server.",
  blocked: "Notifications are blocked for this site. Allow them in the browser settings.",
  off: "Push is off on this device.",
  on: "Push is on for this device. Notifications show a short generic message only.",
};

/**
 * One opt-in control: "Enable push on this device". The permission prompt appears only after a
 * click. The notifications carry no private content (a kind and a generic phrase), and a tap
 * opens the app: approving always happens inside the signed-in app.
 */
export function PushControl({ env: injected }: { readonly env?: PushEnv }): ReactElement {
  const api = useApiClient();
  const [env] = useState<PushEnv>(() => injected ?? createBrowserPushEnv());
  const [serverEnabled, setServerEnabled] = useState<boolean | null>(null);
  const [subscribed, setSubscribed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const installRequired = needsInstalledApp(globalThis.navigator.userAgent, isStandalone());

  useEffect(() => {
    const live = { active: true };
    void (async () => {
      try {
        const config = await api.getPushConfig();
        if (live.active) setServerEnabled(config.enabled);
      } catch {
        // Unknown: the control stays usable-looking but cannot enable without a config.
        if (live.active) setServerEnabled(null);
      }
      try {
        if (env.supported && !installRequired) {
          const existing = await env.current();
          if (live.active) setSubscribed(existing !== null);
        }
      } catch {
        // Treated as not subscribed.
      }
    })();
    return () => {
      live.active = false;
    };
  }, [api, env, installRequired]);

  const status = pushStatusOf({ env, serverEnabled, installRequired, subscribed });

  const enable = useCallback(async () => {
    setBusy(true);
    setFailed(false);
    try {
      const config = await api.getPushConfig();
      if (!config.enabled) {
        setServerEnabled(false);
        return;
      }
      const permission = await env.requestPermission();
      if (permission !== "granted") return;
      const subscription = await env.subscribe(decodeApplicationServerKey(config.publicKey));
      const request = toSubscriptionRequest(subscription);
      if (request === null) throw new Error("PushSubscriptionInvalid");
      const registered = await api.registerPushSubscription(request);
      writeStoredId(registered.id);
      setSubscribed(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }, [api, env]);

  const disable = useCallback(async () => {
    setBusy(true);
    setFailed(false);
    try {
      const id = readStoredId();
      if (id !== null) {
        try {
          await api.removePushSubscription(id);
        } catch {
          // Already gone on the server (404) or unreachable: the browser side still ends below.
        }
        writeStoredId(null);
      }
      await env.unsubscribe();
      setSubscribed(false);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }, [api, env]);

  const canEnable = status === "off";
  const canDisable = status === "on";

  return (
    <div className="push-control">
      <p className="muted" role="status">
        {STATUS_TEXT[status]}
      </p>
      {failed ? (
        <p className="muted" role="alert">
          Could not change the push setting. Try again.
        </p>
      ) : null}
      {canEnable ? (
        <button
          type="button"
          className="button"
          disabled={busy}
          onClick={() => {
            void enable();
          }}
        >
          Enable push on this device
        </button>
      ) : null}
      {canDisable ? (
        <button
          type="button"
          className="button"
          disabled={busy}
          onClick={() => {
            void disable();
          }}
        >
          Turn off push on this device
        </button>
      ) : null}
    </div>
  );
}
