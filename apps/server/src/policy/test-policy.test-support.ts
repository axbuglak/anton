import type { PolicyGate } from "@anton/agent-runtime";
import { DEFAULT_POLICY_CONFIG, createPolicyEngine } from "@anton/policy";
import { ARGUMENT_RISK_RULES } from "./create-policy.js";
import type { PolicyConfig } from "@anton/policy";

/** The real engine with the default config. `obsidian.create` is limited to the given folders. */
export function createTestPolicy(
  options: { config?: PolicyConfig; writableFolders?: readonly string[] } = {},
): PolicyGate {
  return createPolicyEngine({
    config: options.config ?? DEFAULT_POLICY_CONFIG,
    argumentRisks: ARGUMENT_RISK_RULES,
    folderRules: [
      {
        toolId: "obsidian.create",
        argument: "folder",
        allowedFolders: options.writableFolders ?? ["Anton/Inbox"],
      },
    ],
  });
}
