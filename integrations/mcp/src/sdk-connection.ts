import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { resolveEnv } from "./config.js";
import type { McpServerConfig } from "./config.js";
import type { McpCallResult, McpConnection, McpToolDescriptor } from "./connection.js";
import { McpError } from "./mcp-error.js";
import { ScrubbedStdioTransport } from "./stdio-transport.js";

export const MAX_TOOLS_PER_SERVER = 200;
const MAX_LIST_PAGES = 10;
const MAX_DESCRIPTION_CHARS = 2_000;
export const MAX_TOOL_NAME_LENGTH = 64;
export const MAX_INPUT_SCHEMA_BYTES = 16_384;
const TOOL_NAME = /^[A-Za-z0-9_.-]+$/;
const JOINER = "\n";
const CLIENT_INFO = { name: "anton", version: "0.0.0" };

export interface SdkConnectionOptions {
  /** Source of referenced variables. Injected so tests never read the real environment. */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
}

function createTransport(
  config: McpServerConfig,
  hostEnv: SdkConnectionOptions["hostEnv"],
): Transport {
  if (config.transport === "stdio") {
    return new ScrubbedStdioTransport({
      command: config.command,
      args: config.args,
      cwd: config.cwd,
      env: resolveEnv(config.env, hostEnv),
    });
  }
  const headers = resolveEnv(config.headerEnv, hostEnv);
  return new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers } });
}

/** A tool whose name or schema breaks the limits is dropped, never truncated or repaired. */
export function isAcceptableTool(tool: { name: string; inputSchema: unknown }): boolean {
  if (tool.name.length > MAX_TOOL_NAME_LENGTH || !TOOL_NAME.test(tool.name)) return false;
  return Buffer.byteLength(JSON.stringify(tool.inputSchema), "utf8") <= MAX_INPUT_SCHEMA_BYTES;
}

function toDescriptor(tool: {
  name: string;
  description?: string | undefined;
  inputSchema: Record<string, unknown>;
}): McpToolDescriptor {
  return {
    name: tool.name,
    description: (tool.description ?? "").slice(0, MAX_DESCRIPTION_CHARS),
    inputSchema: tool.inputSchema,
  };
}

/** Flattens result content to capped text. Non-text parts become a fixed placeholder. */
function flattenContent(content: unknown, maxChars: number): { text: string; truncated: boolean } {
  const parts: string[] = [];
  let total = 0;
  let truncated = false;
  for (const part of Array.isArray(content) ? content : []) {
    const record = part as { type?: unknown; text?: unknown };
    const piece =
      record.type === "text" && typeof record.text === "string"
        ? record.text
        : `[non-text content omitted: ${typeof record.type === "string" ? record.type.slice(0, 32) : "unknown"}]`;
    const joiner = parts.length === 0 ? 0 : JOINER.length;
    const room = maxChars - total - joiner;
    if (piece.length > room) {
      if (room > 0) parts.push(piece.slice(0, room));
      truncated = true;
      break;
    }
    parts.push(piece);
    total += joiner + piece.length;
  }
  return { text: parts.join(JOINER), truncated };
}

function mapSdkError(error: unknown, timeoutCode: "connect_timeout" | "call_timeout"): McpError {
  if (error instanceof McpError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  // SDK ErrorCode.RequestTimeout is -32001 and ConnectionClosed is -32000.
  if (code === -32001) return new McpError(timeoutCode, "MCP request timed out");
  if (code === -32000) return new McpError("connection_closed", "MCP connection closed");
  return new McpError("protocol_error", "MCP request failed");
}

export function createSdkConnection(
  config: McpServerConfig,
  options: SdkConnectionOptions,
): McpConnection {
  const client = new Client(CLIENT_INFO, { capabilities: {} });
  let closeListener: (() => void) | undefined;
  let closeRequested = false;

  return {
    async connect() {
      const transport = createTransport(config, options.hostEnv);
      client.onclose = () => {
        if (!closeRequested) closeListener?.();
      };
      try {
        await client.connect(transport, { timeout: config.connectTimeoutMs });
      } catch (error) {
        closeRequested = true;
        await client.close().catch(() => undefined);
        const mapped = mapSdkError(error, "connect_timeout");
        throw mapped.code === "protocol_error"
          ? new McpError("connect_failed", "MCP server failed to connect")
          : mapped;
      }
    },

    async listTools() {
      const tools: McpToolDescriptor[] = [];
      let cursor: string | undefined;
      try {
        for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
          const result = await client.listTools(cursor === undefined ? {} : { cursor }, {
            timeout: config.callTimeoutMs,
          });
          tools.push(...result.tools.filter(isAcceptableTool).map(toDescriptor));
          cursor = result.nextCursor;
          if (cursor === undefined || tools.length >= MAX_TOOLS_PER_SERVER) break;
        }
      } catch (error) {
        throw mapSdkError(error, "call_timeout");
      }
      return tools.slice(0, MAX_TOOLS_PER_SERVER);
    },

    async callTool(name, args): Promise<McpCallResult> {
      try {
        const result = await client.callTool({ name, arguments: { ...args } }, undefined, {
          timeout: config.callTimeoutMs,
        });
        const { text, truncated } = flattenContent(result["content"], config.maxOutputChars);
        return { text, truncated, isError: result["isError"] === true };
      } catch (error) {
        throw mapSdkError(error, "call_timeout");
      }
    },

    async close() {
      closeRequested = true;
      await client.close().catch(() => undefined);
    },

    onClose(listener) {
      closeListener = listener;
    },
  };
}
