import { open } from "node:fs/promises";
import { isIP } from "node:net";
import { IntegrationConfigError } from "@anton/tool-registry";
import { z } from "zod";

export const HOME_ASSISTANT_INTEGRATION_ID = "home_assistant";
export const MAX_CONFIG_FILE_BYTES = 64 * 1024;
export const MAX_ENTITIES = 100;
export const MAX_SERVICES_PER_ENTITY = 20;
export const MAX_NOTIFY_RULES = 20;

/** `domain.object_id`, lowercase. At most 80 characters so an approval summary never cuts it. */
export const ENTITY_ID_PATTERN = /^[a-z][a-z0-9_]{0,39}\.[a-z0-9_]{1,39}$/;
export const SERVICE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const RULE_ID_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const TOKEN_PATTERN = /^[\x21-\x7e]{16,2048}$/;
const STATE_WORD = /^[a-z0-9_]{1,32}$/;
const PRIVATE_SUFFIXES = [".local", ".lan", ".home.arpa", ".internal", ".localhost"];

function isPrivateIPv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  const [a, b] = parts;
  if (a === undefined || b === undefined) return false;
  if (a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return a === 172 && b >= 16 && b <= 31;
}

function isPrivateIPv6(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === "::1" || /^f[cd][0-9a-f]{2}:/.test(lower) || /^fe[89ab][0-9a-f]:/.test(lower);
}

/**
 * Whether a clear-text `ws://` connection to this host stays inside the user's own network:
 * loopback, a private LAN address, an mDNS or home-network name, or a single-label name such as
 * `homeassistant`. A public name never qualifies, so the token cannot cross the internet in clear.
 */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const family = isIP(host);
  if (family === 4) return isPrivateIPv4(host);
  if (family === 6) return isPrivateIPv6(host);
  if (host === "localhost") return true;
  if (!host.includes(".")) return host.length > 0;
  return PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * The WebSocket URL for a configured Home Assistant address, or undefined when it is refused:
 * only http, https, ws and wss; no user info (a token must never ride in a URL), no query, no
 * fragment, no path (the one fixed path is added here). A clear-text scheme needs a private host.
 */
export function toWebSocketUrl(text: string): string | undefined {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return undefined;
  }
  const scheme = url.protocol.slice(0, -1);
  if (!["http", "https", "ws", "wss"].includes(scheme)) return undefined;
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return undefined;
  }
  if (url.pathname !== "/" || url.hostname === "") return undefined;
  const secure = scheme === "https" || scheme === "wss";
  if (!secure && !isPrivateHost(url.hostname)) return undefined;
  return `${secure ? "wss" : "ws"}://${url.host}/api/websocket`;
}

const entityEntrySchema = z.strictObject({
  read: z.boolean().default(true),
  services: z.array(z.string().regex(SERVICE_PATTERN)).max(MAX_SERVICES_PER_ENTITY).default([]),
});

export const entityAllowlistSchema = z
  .record(z.string().regex(ENTITY_ID_PATTERN), entityEntrySchema)
  .refine((entities) => Object.keys(entities).length <= MAX_ENTITIES, { error: "too many" });

/**
 * A user-written rule that raises a notification. The text of the notification is fixed and holds
 * the rule id and the entity id only, never anything Home Assistant said.
 */
export const notifyRuleSchema = z
  .strictObject({
    id: z.string().regex(RULE_ID_PATTERN),
    entityId: z.string().regex(ENTITY_ID_PATTERN),
    above: z.number().optional(),
    below: z.number().optional(),
    becomes: z.string().regex(STATE_WORD).optional(),
  })
  .refine(
    (rule) => [rule.above, rule.below, rule.becomes].filter((v) => v !== undefined).length === 1,
    { error: "exactly one of above, below, becomes" },
  );
export type NotifyRule = z.output<typeof notifyRuleSchema>;

/** The user-owned file (`HOMEASSISTANT_CONFIG_FILE`). */
export const homeAssistantFileSchema = z.strictObject({
  version: z.literal(1),
  entities: entityAllowlistSchema,
  notify: z.array(notifyRuleSchema).max(MAX_NOTIFY_RULES).default([]),
});

export const homeAssistantConfigSchema = z
  .strictObject({
    /** Validated for scheme and host here; the socket URL is derived by `toWebSocketUrl`. */
    url: z
      .string()
      .max(300)
      .refine((value) => toWebSocketUrl(value) !== undefined),
    /** Never echoed by a validation error and never part of health. */
    token: z.string().regex(TOKEN_PATTERN),
    entities: entityAllowlistSchema,
    notify: z.array(notifyRuleSchema).max(MAX_NOTIFY_RULES).default([]),
  })
  .refine(
    (config) => config.notify.every((rule) => config.entities[rule.entityId]?.read === true),
    {
      error: "a notify rule needs a readable entity",
      path: ["notify"],
    },
  );
export type HomeAssistantConfig = z.output<typeof homeAssistantConfigSchema>;
export type EntityAllowlist = HomeAssistantConfig["entities"];

export interface HomeAssistantEnv {
  readonly url: string | undefined;
  readonly token: string | undefined;
  readonly configFile: string | undefined;
  /** Entity ids that may be READ only (`HOMEASSISTANT_ALLOWED_ENTITIES`). */
  readonly allowedEntities: readonly string[];
}

async function readCapped(path: string): Promise<string> {
  const handle = await open(path, "r");
  try {
    if (!(await handle.stat()).isFile())
      throw new IntegrationConfigError("home_assistant", ["configFile"]);
    const buffer = Buffer.alloc(MAX_CONFIG_FILE_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_CONFIG_FILE_BYTES) {
      throw new IntegrationConfigError("home_assistant", ["configFile"]);
    }
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Builds the integration config from the environment and the optional file. Undefined means "not
 * configured": no URL, no token, or nothing allowed at all, so no tool is registered. A bad file
 * or entry throws `IntegrationConfigError` naming fields only, so the server stops at startup
 * instead of running with a list the user did not mean.
 */
export async function loadHomeAssistantConfig(
  env: HomeAssistantEnv,
): Promise<z.input<typeof homeAssistantConfigSchema> | undefined> {
  if (env.url === undefined || env.token === undefined) return undefined;
  let file: z.output<typeof homeAssistantFileSchema> = { version: 1, entities: {}, notify: [] };
  if (env.configFile !== undefined) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readCapped(env.configFile));
    } catch (error) {
      if (error instanceof IntegrationConfigError) throw error;
      throw new IntegrationConfigError("home_assistant", ["configFile"]);
    }
    const parsed = homeAssistantFileSchema.safeParse(raw);
    if (!parsed.success) throw new IntegrationConfigError("home_assistant", ["configFile"]);
    file = parsed.data;
  }
  const entities: Record<string, z.output<typeof entityEntrySchema>> = {};
  for (const id of env.allowedEntities) {
    if (!ENTITY_ID_PATTERN.test(id)) {
      throw new IntegrationConfigError("home_assistant", ["allowedEntities"]);
    }
    entities[id] = { read: true, services: [] };
  }
  // The file wins over the plain list for an entity named in both.
  Object.assign(entities, file.entities);
  if (Object.keys(entities).length === 0) return undefined;
  return { url: env.url, token: env.token, entities, notify: file.notify };
}
