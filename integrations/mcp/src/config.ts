import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { McpError } from "./mcp-error.js";

export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_OUTPUT_CHARS = 100_000;
export const MAX_OUTPUT_CHARS_LIMIT = 1_000_000;
export const MAX_SERVERS = 16;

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

const commonShape = {
  id: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,31}$/, "lowercase letters, digits, - and _, max 32 characters"),
  // Off unless the user turns it on: a listed server is not a started server.
  enabled: z.boolean().default(false),
  // Recorded for P6-02, which maps it to the tool risk. Nothing is trusted automatically.
  trust: z.enum(["untrusted", "trusted"]).default("untrusted"),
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

export const mcpConfigFileSchema = z
  .object({ servers: z.array(serverSchema).max(MAX_SERVERS) })
  .strict()
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    for (const server of file.servers) {
      if (seen.has(server.id)) {
        ctx.addIssue({ code: "custom", message: `duplicate server id "${server.id}"` });
      }
      seen.add(server.id);
    }
  });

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
