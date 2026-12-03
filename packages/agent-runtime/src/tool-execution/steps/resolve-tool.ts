import type { ToolCatalog } from "@anton/tool-registry";
import type { Step } from "../contracts.js";

/**
 * Step 1. The name must be one this turn offered to the model AND exist in the catalog, so a
 * registered tool the model was never shown is still `unknown_tool`. The name is only used as a
 * lookup key: it is never stored, logged or echoed.
 */
export function createResolveToolStep(catalog: ToolCatalog): Step {
  return (draft) => {
    const { name } = draft.call;
    // A Set lookup: names such as `__proto__` or `constructor` are plain keys, not properties.
    if (!draft.scope.offeredToolIds.has(name)) return { kind: "reject", reason: "unknown_tool" };
    const resolved = catalog.resolve(name);
    if (resolved === undefined) return { kind: "reject", reason: "unknown_tool" };
    return {
      kind: "continue",
      draft: { ...draft, tool: resolved.metadata, implementation: resolved.implementation },
    };
  };
}
