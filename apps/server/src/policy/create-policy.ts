import {
  HOME_ASSISTANT_CALL_SERVICE_TOOL_ID,
  HOME_ASSISTANT_DOMAIN_RISK,
  HOME_ASSISTANT_UNKNOWN_DOMAIN_RISK,
} from "@anton/integration-home-assistant";
import { createPolicyEngine, loadPolicyConfig } from "@anton/policy";
import type { ArgumentRiskRule, FolderRule, PolicyEngine } from "@anton/policy";
import type { AppConfig } from "../config/app-config.js";

/** The argument that holds the target folder of `obsidian.create`, declared here and never guessed. */
export const OBSIDIAN_CREATE_FOLDER_RULE_ARGUMENT = "folder";

/**
 * The folder rules the server declares (ADR-0037). `obsidian.create` may only target the folders
 * the user listed in `OBSIDIAN_WRITABLE_FOLDERS`; with none listed every call is denied. The
 * policy file can narrow this list, never widen it.
 */
export function createFolderRules(config: AppConfig): readonly FolderRule[] {
  return [
    {
      toolId: "obsidian.create",
      argument: OBSIDIAN_CREATE_FOLDER_RULE_ARGUMENT,
      allowedFolders: config.obsidian.writeEnabled ? config.obsidian.writableFolders : [],
    },
  ];
}

/**
 * Argument-aware risk (ADR-0058): `homeassistant.call_service` is medium for a light and high for
 * a lock, from the domain part of `entityId`. Declared here in code: the policy file cannot
 * change the table, and a high result goes through the fixed high-risk rules.
 */
export const ARGUMENT_RISK_RULES: readonly ArgumentRiskRule[] = [
  {
    toolId: HOME_ASSISTANT_CALL_SERVICE_TOOL_ID,
    argument: "entityId",
    risks: HOME_ASSISTANT_DOMAIN_RISK,
    fallback: HOME_ASSISTANT_UNKNOWN_DOMAIN_RISK,
  },
];

/**
 * Builds the policy engine once at startup. Throws `PolicyConfigError` when `ANTON_POLICY_FILE`
 * is set but unreadable or invalid: the server refuses to start instead of falling back to
 * defaults the user did not choose (fail closed).
 */
export function createServerPolicy(config: AppConfig): PolicyEngine {
  return createPolicyEngine({
    config: loadPolicyConfig(config.policyFile),
    folderRules: createFolderRules(config),
    argumentRisks: ARGUMENT_RISK_RULES,
  });
}
