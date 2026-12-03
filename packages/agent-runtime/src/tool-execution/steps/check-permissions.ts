import type { Step } from "../contracts.js";
import { requireTool } from "./require-draft-fields.js";

/** Step 4. Every permission the tool needs must be granted to this run. Default deny. */
export const checkPermissions: Step = (draft) => {
  const { permissions } = requireTool(draft);
  const allGranted = permissions.every((permission) =>
    draft.scope.grantedPermissions.has(permission),
  );
  return allGranted ? { kind: "continue", draft } : { kind: "reject", reason: "permission_denied" };
};
