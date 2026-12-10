import type { Permission } from "@anton/domain";
import type { Step } from "../contracts.js";
import { requireTool } from "./require-draft-fields.js";

/**
 * Step 4. Every permission the tool needs must be granted to this run. Default deny.
 *
 * `perCallGrantable` lists permissions the run does NOT hold in general but that one approved
 * call may hold for itself (`files.write`, `memory.write`, ADR-0039). A tool whose missing
 * permissions are all in that list continues with `pendingGrant`: the policy step then refuses an
 * `allow` and the approval step is the only way to run it. Any other missing permission is denied.
 */
export function createCheckPermissionsStep(perCallGrantable: ReadonlySet<Permission>): Step {
  return (draft) => {
    const { permissions } = requireTool(draft);
    const missing = permissions.filter(
      (permission) => !draft.scope.grantedPermissions.has(permission),
    );
    if (missing.length === 0) return { kind: "continue", draft };
    if (missing.every((permission) => perCallGrantable.has(permission))) {
      return { kind: "continue", draft: { ...draft, pendingGrant: true } };
    }
    return { kind: "reject", reason: "permission_denied" };
  };
}

export const checkPermissions: Step = createCheckPermissionsStep(new Set());
