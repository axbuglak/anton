import type { ReactElement } from "react";
import { useDesktopQuickInput } from "./use-desktop-bridge.js";

/** Renders nothing. Quick input from the tray or shortcut focuses the message box, if one is on screen. */
export function DesktopQuickInputFocus(): ReactElement | null {
  useDesktopQuickInput(() => {
    document.querySelector("textarea")?.focus();
  });
  return null;
}
