import { PERMISSIONS, RISK_LEVELS } from "@anton/domain";
import type { Permission, PolicyOutcome, RiskLevel } from "@anton/domain";
import { isInsideFolder, parseFolderPath } from "./folder-path.js";
import { deepFreeze } from "./policy-config.js";
import type { PolicyConfig } from "./policy-config.js";

/** What the engine needs to know about a tool. A `ToolMetadata` fits this shape. */
export interface PolicyToolFacts {
  readonly id: string;
  readonly risk: RiskLevel;
  readonly permissions: readonly Permission[];
  readonly enabled: boolean;
}

export interface PolicyQuery {
  readonly tool: PolicyToolFacts;
  /** The validated arguments. Read by folder rules only. */
  readonly input: unknown;
}

/**
 * Where a file tool's folder lives in its arguments. Declared by the composition root per tool,
 * never guessed from argument names: a tool without a rule is not folder-restricted by policy.
 */
export interface FolderRule {
  readonly toolId: string;
  /** Top-level argument that holds the vault-relative folder. */
  readonly argument: string;
  /** Folders the tool may use. Empty denies every call. */
  readonly allowedFolders: readonly string[];
}

export interface PolicyEngine {
  /** Pure and synchronous. Never throws: any failure inside is `deny` with `policy_error`. */
  evaluate(query: PolicyQuery): PolicyOutcome;
}

interface RuleContext {
  readonly tool: PolicyToolFacts;
  readonly input: unknown;
  readonly config: PolicyConfig;
  readonly folders: ReadonlyMap<string, ParsedFolderRule>;
}

/** A rule returns an outcome, or `undefined` to let the next rule decide (Chain of Responsibility). */
export type PolicyRule = (context: RuleContext) => PolicyOutcome | undefined;

interface ParsedFolderRule {
  readonly argument: string;
  readonly allowed: readonly (readonly string[])[];
}

const DENY_ERROR: PolicyOutcome = { decision: "deny", reason: "policy_error" };

const systemExecute: PolicyRule = ({ tool }) =>
  tool.permissions.includes("system.execute")
    ? { decision: "deny", reason: "system_execute_denied" }
    : undefined;

const toolDisabled: PolicyRule = ({ tool }) =>
  tool.enabled ? undefined : { decision: "deny", reason: "tool_disabled" };

const folderRule: PolicyRule = ({ tool, input, folders }) => {
  const rule = folders.get(tool.id);
  if (rule === undefined) return undefined;
  const raw: unknown =
    typeof input === "object" && input !== null ? Reflect.get(input, rule.argument) : null;
  const folder = parseFolderPath(raw);
  if (folder === undefined || folder.length === 0) {
    return { decision: "deny", reason: "folder_argument_invalid" };
  }
  return rule.allowed.some((allowed) => isInsideFolder(allowed, folder))
    ? undefined
    : { decision: "deny", reason: "folder_not_allowed" };
};

const overrideDeny: PolicyRule = ({ tool, config }) =>
  overrideOf(config, tool.id) === "deny"
    ? { decision: "deny", reason: "override_denied" }
    : undefined;

const permissionDeny: PolicyRule = ({ tool, config }) =>
  tool.permissions.some((permission) => config.permissions[permission] === "deny")
    ? { decision: "deny", reason: "permission_denied" }
    : undefined;

const highRiskBlocked: PolicyRule = ({ tool, config }) =>
  tool.risk === "high" && !config.highRiskEnabled
    ? { decision: "deny", reason: "high_risk_blocked" }
    : undefined;

const highRiskNeedsApproval: PolicyRule = ({ tool }) =>
  tool.risk === "high"
    ? { decision: "require_approval", reason: "high_risk_needs_approval" }
    : undefined;

const permissionNeedsApproval: PolicyRule = ({ tool, config }) =>
  tool.permissions.some((permission) => config.permissions[permission] === "require_approval")
    ? { decision: "require_approval", reason: "permission_needs_approval" }
    : undefined;

const overrideNeedsApproval: PolicyRule = ({ tool, config }) =>
  overrideOf(config, tool.id) === "require_approval"
    ? { decision: "require_approval", reason: "override_needs_approval" }
    : undefined;

// A high-risk tool never reaches here: an override cannot loosen it.
const overrideAllowed: PolicyRule = ({ tool, config }) =>
  overrideOf(config, tool.id) === "allow"
    ? { decision: "allow", reason: "override_allowed" }
    : undefined;

const riskDefault: PolicyRule = ({ tool, config }) => {
  if (tool.risk === "low") return { decision: "allow", reason: "low_risk_allowed" };
  if (tool.risk !== "medium") return undefined;
  switch (config.mediumRisk) {
    case "allow":
      return { decision: "allow", reason: "medium_risk_allowed" };
    case "require_approval":
      return { decision: "require_approval", reason: "medium_risk_needs_approval" };
    case "deny":
      return { decision: "deny", reason: "medium_risk_denied" };
  }
};

function overrideOf(config: PolicyConfig, toolId: string): string | undefined {
  // Own properties only: a tool ID such as `constructor` must not find an inherited member.
  return Object.hasOwn(config.tools, toolId) ? config.tools[toolId] : undefined;
}

/**
 * The fixed rule order. Every denying rule comes before every approval rule, and every approval
 * rule before every allowing rule, so deny beats require_approval beats allow whatever the config
 * says. An override or a switch can therefore tighten a decision but never loosen a denial.
 */
export const DEFAULT_POLICY_RULES: readonly PolicyRule[] = [
  systemExecute,
  toolDisabled,
  folderRule,
  overrideDeny,
  permissionDeny,
  highRiskBlocked,
  highRiskNeedsApproval,
  permissionNeedsApproval,
  overrideNeedsApproval,
  overrideAllowed,
  riskDefault,
];

export interface PolicyEngineOptions {
  readonly config: PolicyConfig;
  readonly folderRules?: readonly FolderRule[];
  /** A test seam. Production uses `DEFAULT_POLICY_RULES`. */
  readonly rules?: readonly PolicyRule[];
}

function toSegments(entries: readonly string[] | undefined): (readonly string[])[] {
  return (entries ?? [])
    .map((entry) => parseFolderPath(entry))
    .filter(
      (segments): segments is readonly string[] => segments !== undefined && segments.length > 0,
    );
}

function parseFolderRules(
  rules: readonly FolderRule[],
  config: PolicyConfig,
): ReadonlyMap<string, ParsedFolderRule> {
  const parsed = new Map<string, ParsedFolderRule>();
  for (const rule of rules) {
    const declared = toSegments(rule.allowedFolders);
    const limits = Object.hasOwn(config.folders, rule.toolId)
      ? toSegments(config.folders[rule.toolId])
      : undefined;
    parsed.set(rule.toolId, {
      argument: rule.argument,
      allowed: limits === undefined ? declared : narrow(declared, limits),
    });
  }
  return parsed;
}

/**
 * The user's file can only narrow what the server declared, never widen it. The result is the
 * intersection of the two folder trees: a declared folder inside a limit stays as it is, and a
 * limit inside a declared folder replaces it (declared `Anton`, limit `Anton/Inbox` gives
 * `Anton/Inbox`). A limit with no overlap contributes nothing, so it denies everything.
 */
function narrow(
  declared: readonly (readonly string[])[],
  limits: readonly (readonly string[])[],
): (readonly string[])[] {
  const kept: (readonly string[])[] = [];
  for (const folder of declared) {
    for (const limit of limits) {
      if (isInsideFolder(limit, folder)) kept.push(folder);
      else if (isInsideFolder(folder, limit)) kept.push(limit);
    }
  }
  return kept;
}

const RISK_LEVEL_SET: ReadonlySet<unknown> = new Set(RISK_LEVELS);
const PERMISSION_SET: ReadonlySet<unknown> = new Set(PERMISSIONS);

/**
 * The facts every rule relies on. Checked once, first, so no rule sees an unknown risk, a truthy
 * non-boolean flag or an unknown permission. The input is `unknown` on purpose: a caller can cross
 * a JavaScript boundary (an MCP tool, a test), and the types are not a guarantee there.
 */
function hasValidFacts(tool: unknown): boolean {
  if (typeof tool !== "object" || tool === null) return false;
  const { id, risk, enabled, permissions } = tool as Record<string, unknown>;
  return (
    typeof id === "string" &&
    RISK_LEVEL_SET.has(risk) &&
    typeof enabled === "boolean" &&
    Array.isArray(permissions) &&
    permissions.every((permission: unknown) => PERMISSION_SET.has(permission))
  );
}

/**
 * Builds the engine once. The config is copied and deep-frozen at construction, so neither the
 * caller's object nor a shared one (such as `DEFAULT_POLICY_CONFIG`) can change what this engine
 * decides afterwards. The folder rules are parsed once too.
 */
export function createPolicyEngine(options: PolicyEngineOptions): PolicyEngine {
  const config = deepFreeze(structuredClone(options.config));
  const rules = options.rules ?? DEFAULT_POLICY_RULES;
  const folders = parseFolderRules(options.folderRules ?? [], config);

  return {
    evaluate(query) {
      try {
        if (!hasValidFacts(query.tool)) return DENY_ERROR;
        const context: RuleContext = { tool: query.tool, input: query.input, config, folders };
        for (const rule of rules) {
          const outcome = rule(context);
          if (outcome !== undefined) return outcome;
        }
        // No rule decided (an unknown risk level): fail closed.
        return DENY_ERROR;
      } catch {
        // A rule or a hostile getter threw. Nothing about the error is kept: it can quote input.
        return DENY_ERROR;
      }
    },
  };
}
