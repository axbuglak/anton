export type InstallHint = "ios-share" | "prompt" | null;

export interface InstallHintInput {
  readonly userAgent: string;
  /** True inside an installed app (display-mode standalone, or iOS navigator.standalone). */
  readonly standalone: boolean;
  readonly dismissed: boolean;
  /** A `beforeinstallprompt` event was captured (Chromium based browsers). */
  readonly canPrompt: boolean;
}

// iPadOS reports a desktop Mac user agent, so it is not detected here: it simply gets no hint.
const IOS_PATTERN = /iPhone|iPad|iPod/;
// Other iOS browsers cannot add to the home screen the same way, only Safari is hinted.
const NON_SAFARI_IOS = /CriOS|FxiOS|EdgiOS|OPiOS/;

export function installHint(input: InstallHintInput): InstallHint {
  if (input.standalone || input.dismissed) return null;
  if (input.canPrompt) return "prompt";
  if (IOS_PATTERN.test(input.userAgent) && !NON_SAFARI_IOS.test(input.userAgent))
    return "ios-share";
  return null;
}

export const INSTALL_HINT_TEXT: Readonly<Record<Exclude<InstallHint, null>, string>> = {
  "ios-share":
    "To install: tap Share, then Add to Home Screen. Pair again inside the installed app.",
  prompt: "Install Anton as an app on this device.",
};
