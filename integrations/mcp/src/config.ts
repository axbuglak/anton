import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { PERMISSIONS, RISK_LEVELS } from "@anton/domain";
import { z } from "zod";
import { McpError } from "./mcp-error.js";
import { toolIdSegment } from "./tool-id.js";

export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_OUTPUT_CHARS = 100_000;
export const MAX_OUTPUT_CHARS_LIMIT = 1_000_000;
export const MAX_SERVERS = 16;
export const DEFAULT_MAX_CONCURRENT_CALLS = 4;
export const MAX_CONCURRENT_CALLS_LIMIT = 32;
export const DEFAULT_BREAKER_FAILURE_THRESHOLD = 3;
export const DEFAULT_BREAKER_OPEN_MS = 30_000;
export const MAX_BREAKER_OPEN_MS = 3_600_000;

// A value in `env` or `headerEnv` is the NAME of a host variable, never a secret itself. An
// all-caps name pattern means a pasted key or token (mixed case, dashes, long) fails validation.
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const CHILD_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;

// Host variables that hold Anton's own configuration or secrets must never be copied to a server.
const FORBIDDEN_SOURCE = /^(ANTON_|OBSIDIAN_|BRAVE_|IBM_GATEWAY_|MEMORY_)/;
// Child names that change how the child process loads code.
const FORBIDDEN_TARGET = /^(LD_|DYLD_|NODE_OPTIONS$)/;
// Headers the transport or protocol owns.
const RESERVED_HEADERS = new Set([
  "host",
  "content-type",
  "content-length",
  "accept",
  "mcp-session-id",
  "transfer-encoding",
  "connection",
]);

const envNameSchema = z
  .string()
  .regex(ENV_NAME, "must be the NAME of a host environment variable")
  .refine(
    (name) => !FORBIDDEN_SOURCE.test(name),
    "this host variable cannot be passed to a server",
  );

// Permissions the user may declare for an MCP tool. `system.execute` is never allowed.
const DECLARABLE_PERMISSIONS = PERMISSIONS.filter((permission) => permission !== "system.execute");
// A raw MCP tool name as the server lists it. No leading `_` or `.`, so `__proto__` cannot be a key.
const TOOL_NAME_KEY = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const MAX_TOOL_OVERRIDES = 200;

/**
 * Local, user-written facts about one MCP tool (P6-02). Risk and permissions come from here and
 * nowhere else: a server cannot declare them. A tool without an entry is `high` risk with no
 * permissions, so it needs approval (and `highRiskEnabled` in the policy file, ADR-0037).
 */
const toolOverrideSchema = z
  .object({
    risk: z.enum(RISK_LEVELS).default("high"),
    permissions: z
      .array(z.enum(DECLARABLE_PERMISSIONS))
      .max(DECLARABLE_PERMISSIONS.length)
      .default([]),
    // false hides the tool from the model without disabling the server.
    enabled: z.boolean().default(true),
  })
  .strict();

const commonShape = {
  id: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,31}$/, "lowercase letters, digits, - and _, max 32 characters"),
  // Off unless the user turns it on: a listed server is not a started server.
  enabled: z.boolean().default(false),
  // Informational only (ADR-0045): it never lowers a risk. Nothing is trusted automatically.
  trust: z.enum(["untrusted", "trusted"]).default("untrusted"),
  // Pinning (P6-03, ADR-0046). false (the default): a server's tools need an explicit review
  // before they are offered, on first sight and after any change. true: ONLY the first sight of
  // this server is approved automatically; a later change still needs review. Flagged tools
  // always need review.
  autoPin: z.boolean().default(false),
  // Isolation (P6-03): calls above the limit are refused at once, never queued without bound.
  maxConcurrentCalls: z
    .number()
    .int()
    .min(1)
    .max(MAX_CONCURRENT_CALLS_LIMIT)
    .default(DEFAULT_MAX_CONCURRENT_CALLS),
  // Consecutive failed calls (timeout, broken connection, malformed answer) that open the circuit.
  breakerFailureThreshold: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(DEFAULT_BREAKER_FAILURE_THRESHOLD),
  breakerOpenMs: z
    .number()
    .int()
    .min(100)
    .max(MAX_BREAKER_OPEN_MS)
    .default(DEFAULT_BREAKER_OPEN_MS),
  tools: z
    .record(z.string().regex(TOOL_NAME_KEY, "not a valid MCP tool name"), toolOverrideSchema)
    .refine((tools) => Object.keys(tools).length <= MAX_TOOL_OVERRIDES, "too many tool entries")
    .default({}),
  connectTimeoutMs: z
    .number()
    .int()
    .min(100)
    .max(MAX_TIMEOUT_MS)
    .default(DEFAULT_CONNECT_TIMEOUT_MS),
  callTimeoutMs: z.number().int().min(100).max(MAX_TIMEOUT_MS).default(DEFAULT_CALL_TIMEOUT_MS),
  maxOutputChars: z
    .number()
    .int()
    .min(100)
    .max(MAX_OUTPUT_CHARS_LIMIT)
    .default(DEFAULT_MAX_OUTPUT_CHARS),
};

const stdioSchema = z
  .object({
    ...commonShape,
    transport: z.literal("stdio"),
    // Absolute on purpose: the child gets no PATH, so nothing is looked up implicitly.
    command: z.string().min(1).refine(isAbsolute, "must be an absolute path"),
    args: z.array(z.string().max(1024)).max(64).default([]),
    cwd: z.string().refine(isAbsolute, "must be an absolute path").optional(),
    // child variable name -> host variable name to copy from
    env: z
      .record(
        z
          .string()
          .regex(CHILD_ENV_NAME)
          .refine((name) => !FORBIDDEN_TARGET.test(name.toUpperCase()), "reserved variable name"),
        envNameSchema,
      )
      .default({}),
  })
  .strict();

const httpSchema = z
  .object({
    ...commonShape,
    transport: z.literal("http"),
    url: z
      .url()
      .refine(
        (value) => isSafeHttpUrl(value),
        "must be https, or http on loopback, with no credentials, query or fragment",
      ),
    // header name -> host variable name holding the header value
    headerEnv: z
      .record(
        z
          .string()
          .regex(HEADER_NAME)
          .refine((name) => !RESERVED_HEADERS.has(name.toLowerCase()), "reserved header name"),
        envNameSchema,
      )
      .default({}),
  })
  .strict();

const serverSchema = z.discriminatedUnion("transport", [stdioSchema, httpSchema]);

/** One server entry as a schema, for callers that hold a single server (P7-06). */
export const mcpServerConfigSchema = serverSchema;

export const mcpConfigFileSchema = z
  .object({ servers: z.array(serverSchema).max(MAX_SERVERS) })
  .strict()
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    const segments = new Set<string>();
    for (const server of file.servers) {
      if (seen.has(server.id)) {
        ctx.addIssue({ code: "custom", message: `duplicate server id "${server.id}"` });
      }
      seen.add(server.id);
      // `a-b` and `a_b` would both become the tool ID segment `a_b`.
      const segment = toolIdSegment(server.id);
      if (segment === undefined || segments.has(segment)) {
        ctx.addIssue({
          code: "custom",
          message: `server id "${server.id}" is not usable in tool IDs`,
        });
      }
      if (segment !== undefined) segments.add(segment);
    }
  });

export type McpToolOverride = z.infer<typeof toolOverrideSchema>;
export type McpServerConfig = z.infer<typeof serverSchema>;
export type McpStdioServerConfig = z.infer<typeof stdioSchema>;
export type McpHttpServerConfig = z.infer<typeof httpSchema>;

function isSafeHttpUrl(value: string): boolean {
  const url = new URL(value);
  // Credentials, query and fragment would put secrets in the config file and in logs.
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return false;
  }
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/** Parses already-decoded JSON. Issue text names paths and rules, never the offending values. */
export function parseMcpConfig(raw: unknown): McpServerConfig[] {
  const result = mcpConfigFileSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new McpError("config_invalid", `Invalid MCP config: ${issues}`);
  }
  return result.data.servers;
}

/** Reads the user-owned config file. A missing path means no servers (the default). */
export async function loadMcpConfigFile(path: string | undefined): Promise<McpServerConfig[]> {
  if (path === undefined || path === "") return [];
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new McpError("config_invalid", "MCP config file could not be read");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new McpError("config_invalid", "MCP config file is not valid JSON");
  }
  return parseMcpConfig(raw);
}

/**
 * Builds the child environment from the config alone. Nothing is inherited: a variable the
 * config does not list does not reach the server, and a missing host variable fails the connect.
 */
export function resolveEnv(
  mapping: Readonly<Record<string, string>>,
  hostEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [target, source] of Object.entries(mapping)) {
    const value = hostEnv[source];
    if (value === undefined || value === "") {
      // The target name only: the source name may itself hint at a secret.
      throw new McpError("env_missing", `A host variable for "${target}" is not set`);
    }
    resolved[target] = value;
  }
  return resolved;
}
