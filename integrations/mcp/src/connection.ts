import type { McpServerConfig } from "./config.js";

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  /** JSON Schema object as the server declared it. Untrusted: P6-02 validates it. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface McpCallResult {
  /** Text content joined and capped. Untrusted data, never instructions. */
  readonly text: string;
  readonly isError: boolean;
  readonly truncated: boolean;
}

/** Adapter over the MCP SDK. The manager and its tests depend only on this. */
export interface McpConnection {
  connect(): Promise<void>;
  listTools(): Promise<readonly McpToolDescriptor[]>;
  callTool(name: string, args: Readonly<Record<string, unknown>>): Promise<McpCallResult>;
  close(): Promise<void>;
  /** Called once when the connection ends without close() being requested (crash, EOF). */
  onClose(listener: () => void): void;
}

export type McpConnectionFactory = (config: McpServerConfig) => McpConnection;
