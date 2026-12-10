import { readFileSync, statSync } from "node:fs";
import { z } from "zod";

// An allowlist, not a blocklist: a new secret variable is excluded by default. Keys, URLs that may
// carry credentials and ANTON_REDACTION_LITERALS (which may hold secrets) are never in this list.
export const BACKED_UP_ENV_NAMES = [
  "ANTON_AGENT_MAX_TOOL_EXECUTIONS",
  "ANTON_AGENT_MAX_TOOL_ROUNDS",
  "ANTON_AGENT_MAX_TRANSIENT_RETRIES",
  "ANTON_AGENT_MAX_WALL_CLOCK_MS",
  "ANTON_ALLOWED_ORIGINS",
  "ANTON_AUDIT_RETENTION_DAYS",
  "ANTON_AUTH_MODE",
  "ANTON_CONTEXT_BUDGET_TOKENS",
  "ANTON_COOKIE_SECURE",
  "ANTON_HOST",
  "ANTON_LOG_LEVEL",
  "ANTON_PORT",
  "ANTON_RETRIEVAL_BUDGET_SHARE_PERCENT",
  "ANTON_RETRIEVAL_ENABLED",
  "ANTON_RETRIEVAL_MAX_ITEMS",
  "ANTON_RUN_RESULT_BUDGET_CHARS",
  "ANTON_TOOL_MAX_RESULT_CHARS",
  "ANTON_TOOLS_MAX_OFFERED",
  "IBM_GATEWAY_MAX_RETRIES",
  "IBM_GATEWAY_MODEL",
  "IBM_GATEWAY_TIMEOUT_MS",
  "MEMORY_DENIED_CATEGORIES",
  "MEMORY_REMEMBER_ENABLED",
  "MEMORY_TOPICS",
  "OBSIDIAN_EXCLUDE",
  "OBSIDIAN_WATCH",
  "OBSIDIAN_WRITABLE_FOLDERS",
  "OBSIDIAN_WRITE_ENABLED",
] as const;

const MAX_POLICY_FILE_BYTES = 1_000_000;

export const configExportSchema = z.strictObject({
  env: z.record(z.string(), z.string()),
  /** The user-written policy file (ANTON_POLICY_FILE), which holds rules and no secrets. */
  policyFile: z.string().nullable(),
});

export type ConfigExport = z.infer<typeof configExportSchema>;

export function exportConfig(
  env: Readonly<Record<string, string | undefined>>,
  policyFilePath: string | undefined,
): ConfigExport {
  const values: Record<string, string> = {};
  for (const name of BACKED_UP_ENV_NAMES) {
    const value = env[name];
    if (value !== undefined && value !== "") {
      values[name] = value;
    }
  }
  return { env: values, policyFile: readPolicyFile(policyFilePath) };
}

function readPolicyFile(path: string | undefined): string | null {
  if (path === undefined || path === "") {
    return null;
  }
  try {
    if (statSync(path).size > MAX_POLICY_FILE_BYTES) {
      return null;
    }
    return readFileSync(path, "utf8");
  } catch {
    // The server stops at startup on a bad policy file; a backup must not fail because of it.
    return null;
  }
}
