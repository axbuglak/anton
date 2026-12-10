import { useEffect, useRef } from "react";
import { resolveDesktopBridge, type DesktopBridge } from "./desktop-bridge.js";

let cached: DesktopBridge | undefined;

/** Resolved once: the shell injects its object before the page scripts run. */
export function useDesktopBridge(): DesktopBridge {
  cached ??= resolveDesktopBridge(globalThis);
  return cached;
}

/** Test seam: drop the cached bridge so the next hook call detects again. */
export function resetDesktopBridgeForTests(): void {
  cached = undefined;
}

export function useDesktopQuickInput(handler: () => void): void {
  const bridge = useDesktopBridge();
  const latest = useRef(handler);
  useEffect(() => {
    latest.current = handler;
  });
  useEffect(
    () =>
      bridge.onQuickInput(() => {
        latest.current();
      }),
    [bridge],
  );
}
