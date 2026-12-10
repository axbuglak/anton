import type { McpPinService } from "../pin-service.js";

/** Test helper: the user reviews the server as it is now and approves every tool by name. */
export function approveAll(pins: McpPinService, serverId: string): number {
  const view = pins.review(serverId);
  if (view === undefined) return 0;
  return pins.approvePin(serverId, {
    toolListHash: view.toolListHash,
    tools: view.tools
      .filter((tool) => tool.status === "needs_review")
      .map((tool) => ({ name: tool.name, definitionHash: tool.definitionHash })),
  });
}
