import type { ConnectionStatus } from "../connection/connection-monitor.js";

export type BannerKind = "offline" | "reconnecting" | "unreachable";

export interface BannerInput {
  /** `navigator.onLine`. False is reliable, true only means "a network interface exists". */
  readonly online: boolean;
  readonly status: ConnectionStatus;
}

/**
 * What the offline banner says, or null when nothing needs saying. The first "connecting" probe
 * at startup is not an outage, so it shows nothing.
 */
export function bannerKind({ online, status }: BannerInput): BannerKind | null {
  if (!online) return "offline";
  if (status.state !== "disconnected") return null;
  // A refused origin is a configuration problem the connection indicator already explains.
  if (status.reason === "forbidden") return null;
  return status.reason === "unreachable" ? "unreachable" : "reconnecting";
}

export const BANNER_TEXT: Readonly<Record<BannerKind, string>> = {
  offline: "You are offline. Loaded conversations stay readable. Sending needs a connection.",
  unreachable: "Cannot reach your Anton server. Retrying. Check Tailscale on this device.",
  reconnecting: "Reconnecting to your Anton server…",
};
