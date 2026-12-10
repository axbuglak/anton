import type { ReactElement } from "react";
import type { ConnectionStatus } from "../connection/connection-monitor.js";
import { BANNER_TEXT, bannerKind } from "./banner-state.js";
import { useOnline } from "./use-online.js";

/**
 * Plain-text notice above the content when the device or the server is unreachable. The run
 * stream resumes by itself through the replay in api-client, so no action is offered here.
 */
export function OfflineBanner({ status }: { readonly status: ConnectionStatus }): ReactElement {
  const online = useOnline();
  const kind = bannerKind({ online, status });
  // The live region stays mounted, so the change is announced when text appears.
  return (
    <div
      className="offline-banner"
      aria-live="polite"
      data-testid="offline-banner"
      data-kind={kind ?? "none"}
      hidden={kind === null}
    >
      {kind === null ? "" : BANNER_TEXT[kind]}
    </div>
  );
}
