import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

const MAX_LINE_BYTES = 4 * 1024 * 1024;
const KILL_GRACE_MS = 1_500;

const liveChildren = new Set<ChildProcess>();

/** Last resort for process exit: a synchronous SIGKILL of every child still running. */
export function killLiveMcpChildren(): void {
  for (const child of liveChildren) child.kill("SIGKILL");
  liveChildren.clear();
}

export interface ScrubbedStdioOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
  /** The complete child environment. Nothing else is inherited. */
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Own stdio transport instead of the SDK's: the SDK always merges HOME, PATH, USER and others
 * into the child environment, and the PRD allows only the variables the config lists. stderr is
 * discarded so server diagnostics (which may echo secrets) never reach our logs.
 */
export class ScrubbedStdioTransport implements Transport {
  onclose: (() => void) | undefined;
  onerror: ((error: Error) => void) | undefined;
  onmessage: ((message: JSONRPCMessage) => void) | undefined;
  private child: ChildProcess | undefined;
  private buffer = "";
  private closing = false;

  constructor(private readonly options: ScrubbedStdioOptions) {}

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.options.command, [...this.options.args], {
        env: { ...this.options.env },
        cwd: this.options.cwd,
        stdio: ["pipe", "pipe", "ignore"],
        shell: false,
      });
      this.child = child;
      liveChildren.add(child);
      child.once("error", (error) => {
        reject(error);
        this.onerror?.(error);
      });
      child.once("spawn", () => {
        resolve();
      });
      child.once("close", () => {
        liveChildren.delete(child);
        this.child = undefined;
        this.onclose?.();
      });
      child.stdin.on("error", (error) => {
        this.onerror?.(error);
      });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        this.receive(chunk);
      });
    });
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer, "utf8") > MAX_LINE_BYTES) {
      this.buffer = "";
      this.onerror?.(new Error("MCP server message exceeded the size limit"));
      void this.close();
      return;
    }
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line !== "") this.dispatch(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  private dispatch(line: string): void {
    try {
      this.onmessage?.(JSONRPCMessageSchema.parse(JSON.parse(line)));
    } catch {
      // A malformed line is dropped, never echoed: its content is untrusted.
      this.onerror?.(new Error("MCP server sent a malformed message"));
    }
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      const stdin = this.child?.stdin;
      if (stdin === undefined || stdin === null || stdin.destroyed) {
        reject(new Error("Not connected"));
        return;
      }
      stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error === null || error === undefined) resolve();
        else reject(error);
      });
    });
  }

  async close(): Promise<void> {
    const child = this.child;
    if (child === undefined || this.closing) return;
    this.closing = true;
    const exited = new Promise<void>((resolve) =>
      child.once("close", () => {
        resolve();
      }),
    );
    child.stdin?.end();
    const grace = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    grace.unref();
    child.kill("SIGTERM");
    await exited;
    clearTimeout(grace);
  }
}
