import type { Step } from "../contracts.js";
import { requireTool } from "./require-draft-fields.js";

/**
 * Step 3. Reads the flag from the metadata snapshot taken at resolve time. The final guard reads
 * the live flag again just before execution, so a tool disabled in between is still caught.
 */
export const checkEnabled: Step = (draft) =>
  requireTool(draft).enabled ? { kind: "continue", draft } : { kind: "reject", reason: "disabled" };
