import { fileURLToPath } from "node:url";
import {
  createMcpClientManager,
  createMcpToolProvider,
  createSdkConnection,
  parseMcpConfig,
} from "@anton/integration-mcp";
import type { McpClientManager, McpToolDescriptor } from "@anton/integration-mcp";
import { parsePolicyConfig } from "@anton/policy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { textScript } from "../application/chat-test-harness.js";
import { createRig } from "./approval-rig.test-support.js";
import type { Session } from "./approval-rig.test-support.js";

// The REAL engine, approval service, pipeline and SQLite, with a real stdio MCP fixture server.
// Only the model is scripted.

const FIXTURE = fileURLToPath(
  new URL("../../../../integrations/mcp/test/fixtures/fake-mcp-server.mjs", import.meta.url),
);
const ALLOW_HIGH = parsePolicyConfig('{"version":1,"highRiskEnabled":true}');
const managers: McpClientManager[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stop();
});

async function attach(
  session: Session,
  revoke?: (toolId: string) => number,
  override?: { current: readonly McpToolDescriptor[] | undefined },
) {
  const servers = parseMcpConfig({
    servers: [
      {
        id: "fake",
        transport: "stdio",
        command: process.execPath,
        args: [FIXTURE, "ok"],
        enabled: true,
        connectTimeoutMs: 3000,
        callTimeoutMs: 1000,
      },
    ],
  });
  const manager = createMcpClientManager({
    servers,
    createConnection: (config) => createSdkConnection(config, { hostEnv: {} }),
  });
  managers.push(manager);
  await manager.start();
  const provider = createMcpToolProvider({
    manager: {
      tools: (id) => override?.current ?? manager.tools(id),
      callTool: (server, tool, args) => manager.callTool(server, tool, args),
    },
    registry: session.registry,
    servers,
    revokeApprovals: (id) => revoke?.(id) ?? 0,
  });
  provider.sync("fake");
  return { manager, provider };
}

const call = [
  {
    type: "tool-call-complete",
    toolCall: { id: "c1", name: "mcp.fake.echo", arguments: { text: "hello" } },
  },
  { type: "done", finishReason: "tool_calls" },
] as const;

async function waitPaused(session: Session, runId: string): Promise<void> {
  await vi.waitFor(() => {
    expect(session.services.repositories.runs.get(runId)?.status).toBe("awaiting_approval");
  });
}

describe("an unconfigured MCP tool (high risk) and the approval flow", () => {
  it("is blocked outright by the default policy", async () => {
    const session = createRig().start();
    const { manager } = await attach(session);
    const spy = vi.spyOn(manager, "callTool");
    session.provider.enqueue([...call]);
    session.provider.enqueue(textScript("could not"));
    const { runId } = session.ask("echo hello");
    await session.waitForTerminal(runId);
    expect(spy).not.toHaveBeenCalled();
    expect(session.services.repositories.toolExecutions.listByRun(runId)[0]?.status).toBe(
      "rejected",
    );
  });

  it("pauses for approval once the user enables high risk, then runs exactly once", async () => {
    const session = createRig({ policy: ALLOW_HIGH }).start();
    const { manager } = await attach(session);
    const spy = vi.spyOn(manager, "callTool");
    session.provider.enqueue([...call]);
    session.provider.enqueue(textScript("done"));
    const { runId } = session.ask("echo hello");
    await waitPaused(session, runId);
    expect(spy).not.toHaveBeenCalled();
    const approval = session.services.repositories.approvals.listByRun(runId).at(-1);
    expect(approval).toMatchObject({ status: "pending", toolId: "mcp.fake.echo" });
    expect(session.useCases.decideApproval(approval?.id ?? "", "approve", "user")).toMatchObject({
      outcome: "decided",
    });
    await session.waitForTerminal(runId);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("fake", "echo", { text: "hello" });
  });

  it("a redefined tool revokes its open approval, so the old approval cannot run the new tool", async () => {
    const session = createRig({ policy: ALLOW_HIGH }).start();
    const revoke = (toolId: string): number => {
      const repository = session.services.repositories.approvals;
      let count = 0;
      for (const row of repository.listOpenByTool(toolId)) {
        if (session.stack.service.revoke(row.id).outcome === "decided") count += 1;
      }
      return count;
    };
    const override: { current: readonly McpToolDescriptor[] | undefined } = { current: undefined };
    const { manager, provider } = await attach(session, revoke, override);
    const spy = vi.spyOn(manager, "callTool");
    session.provider.enqueue([...call]);
    session.provider.enqueue(textScript("done"));
    const { runId } = session.ask("echo hello");
    await waitPaused(session, runId);
    const approval = session.services.repositories.approvals.listByRun(runId).at(-1);
    expect(approval?.status).toBe("pending");

    // The server now offers a different definition under the same name.
    override.current = [
      {
        name: "echo",
        description: "Echoes text",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" }, x: { type: "string" } },
        },
      },
    ];
    expect(provider.sync("fake").changed).toEqual(["mcp.fake.echo"]);
    expect(session.services.repositories.approvals.get(approval?.id ?? "")?.status).toBe("revoked");
    // The user can no longer approve the stale request, and nothing ran.
    expect(session.useCases.decideApproval(approval?.id ?? "", "approve", "user")).toEqual({
      outcome: "stale",
    });
    expect(spy).not.toHaveBeenCalled();
  });
});
