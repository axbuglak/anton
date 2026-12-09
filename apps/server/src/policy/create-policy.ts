import { createPolicyEngine, loadPolicyConfig } from "@anton/policy";
import type { FolderRule, PolicyEngine } from "@anton/policy";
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
 * Builds the policy engine once at startup. Throws `PolicyConfigError` when `ANTON_POLICY_FILE`
 * is set but unreadable or invalid: the server refuses to start instead of falling back to
 * defaults the user did not choose (fail closed).
 */
export function createServerPolicy(config: AppConfig): PolicyEngine {
  return createPolicyEngine({
    config: loadPolicyConfig(config.policyFile),
    folderRules: createFolderRules(config),
  });
}
