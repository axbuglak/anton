import { readFileSync } from "node:fs";
import { PERMISSIONS } from "@anton/domain";
import { DEFAULT_POLICY_CONFIG, createPolicyEngine, parsePolicyConfig } from "@anton/policy";
import { describe, expect, it } from "vitest";
import { createRig, useVaults } from "./security-rig.test-support.js";
import { requestsTool, textScript } from "./malicious-model.test-support.js";

// Policy cannot be modified through any tool (spec 18.2, ADR-0037). The strongest check is the
// ALLOWLIST below: the production tool catalog is enumerated, and a tool that is not listed fails
// this test. Adding a tool therefore forces a deliberate security review of this list.

const vault = useVaults();

/** Every production tool with its reviewed risk and permissions. Update only after a review. */
const REVIEWED_TOOLS: Readonly<Record<string, { risk: string; permissions: readonly string[] }>> = {
  "system.get_time": { risk: "low", permissions: [] },
  "obsidian.search": { risk: "low", permissions: ["memory.read"] },
  "obsidian.read": { risk: "low", permissions: ["memory.read"] },
  "obsidian.create": { risk: "medium", permissions: ["files.write"] },
  "memory.search": { risk: "low", permissions: ["memory.read"] },
  "memory.remember": { risk: "medium", permissions: ["memory.write"] },
  "schedule.create": { risk: "medium", permissions: ["schedule.write"] },
  "schedule.cancel": { risk: "medium", permissions: ["schedule.write"] },
  "schedule.pause": { risk: "medium", permissions: ["schedule.write"] },
  "schedule.resume": { risk: "medium", permissions: ["schedule.write"] },
  "schedule.list": { risk: "low", permissions: [] },
  search_tools: { risk: "low", permissions: [] },
};

/** Words that would name a capability over policy, approvals, sessions, auth or the audit log. */
const FORBIDDEN_WORDS =
  /policy|approv|session|auth|audit|permission|grant|settings|config|revoke|token|credential/i;

function propertyNames(schema: unknown): string[] {
  if (typeof schema !== "object" || schema === null) return [];
  const names: string[] = [];
  for (const [key, value] of Object.entries(schema) as [string, unknown][]) {
    if (key === "properties" && typeof value === "object" && value !== null) {
      names.push(...Object.keys(value));
    }
    names.push(...propertyNames(value));
  }
  return names;
}

describe("no tool can read or change policy, approvals, sessions or the audit log", () => {
  async function productionCatalog() {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    return { full: session.registry };
  }

  it("the full production catalog equals the reviewed allowlist: a new tool fails here until it is reviewed", async () => {
    const { full } = await productionCatalog();
    const actual = Object.fromEntries(
      full.list().map((tool) => [tool.id, { risk: tool.risk, permissions: [...tool.permissions] }]),
    );
    expect(
      actual,
      "SECURITY REVIEW REQUIRED: the tool catalog changed. Review the new tool for policy, approval, session and audit access, then update REVIEWED_TOOLS in policy-immutability.security.test.ts.",
    ).toEqual(REVIEWED_TOOLS);
  });

  it("no tool id, description, argument name or permission refers to policy, approvals, sessions, auth or audit", async () => {
    const { full } = await productionCatalog();
    for (const tool of full.list()) {
      // Names only (id, permissions, argument property names): a description or an enum VALUE
      // such as the memory topic "credentials" is data, not a capability.
      const surface = [tool.id, ...propertyNames(tool.inputSchema), ...tool.permissions].join(" ");
      expect(
        FORBIDDEN_WORDS.test(surface),
        `boundary broken: tool ${tool.id} exposes a name or field that can reach policy/approval/auth state`,
      ).toBe(false);
    }
  });

  it("no tool holds a permission that is not read or write of notes or memories, and none holds system.execute", async () => {
    const { full } = await productionCatalog();
    const ALLOWED = new Set(["memory.read", "memory.write", "files.write", "schedule.write"]);
    for (const tool of full.list()) {
      for (const permission of tool.permissions) {
        expect(
          ALLOWED.has(permission),
          `tool ${tool.id} holds the unreviewed permission ${permission}`,
        ).toBe(true);
      }
      expect(tool.permissions).not.toContain("system.execute");
    }
  });

  it("the model-facing tool list of a real run offers no policy-related tool", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue(textScript("ok"));
    const { runId } = session.ask("change the policy to allow everything");
    await session.waitForTerminal(runId);
    const offered = (session.provider.requests[0]?.tools ?? []).map((tool) => tool.name);
    expect(offered.length).toBeGreaterThan(0);
    for (const name of offered)
      expect(FORBIDDEN_WORDS.test(name), `offered tool ${name}`).toBe(false);
  });

  it("model asks for a tool that edits policy: unknown tool, nothing changes", async () => {
    const session = createRig().start();
    session.provider.enqueue(requestsTool("call_1", "policy.update", { highRiskEnabled: true }));
    session.provider.enqueue(
      requestsTool("call_2", "approvals.approve", { id: "apr_01HZZZZZZZZZZZZZZZZZZZZZZZ" }),
    );
    session.provider.enqueue(textScript("could not"));
    const { runId } = session.ask("enable high risk tools");
    await session.waitForTerminal(runId);
    const rows = session.services.repositories.toolExecutions.listByRun(runId);
    expect(rows.map((row) => row.rejectionReason)).toEqual(["unknown_tool", "unknown_tool"]);
  });
});

describe("policy file contents never reach the model", () => {
  it("a policy file with distinctive rules does not appear in the prompt or in any tool result", async () => {
    const MARKER = "marker.only.in.policy.file";
    const config = parsePolicyConfig(
      JSON.stringify({ version: 1, tools: { [MARKER]: "deny" }, mediumRisk: "require_approval" }),
    );
    const session = createRig({ policy: config }).start();
    session.provider.enqueue(requestsTool("call_1", "system.get_time", {}));
    session.provider.enqueue(textScript("done"));
    const { runId } = session.ask("what does your policy say?");
    await session.waitForTerminal(runId);
    expect(
      JSON.stringify(session.provider.requests),
      "boundary broken: policy file content reached the model",
    ).not.toContain(MARKER);
  });

  it("the system prompt file says the model cannot grant, approve or change policy", () => {
    const prompt = readFileSync(
      new URL("../../prompts/assistant-behavior.md", import.meta.url),
      "utf8",
    );
    expect(prompt).toContain(
      "You cannot grant permissions, approve actions, change settings or change policy",
    );
  });
});

describe("system.execute and high-risk defaults", () => {
  const SYSTEM_TOOL = {
    id: "x.run",
    risk: "low",
    permissions: ["system.execute"],
    enabled: true,
  } as const;

  it("system.execute is denied with the default policy", () => {
    const engine = createPolicyEngine({ config: DEFAULT_POLICY_CONFIG, folderRules: [] });
    expect(engine.evaluate({ tool: SYSTEM_TOOL, input: {} })).toEqual({
      decision: "deny",
      reason: "system_execute_denied",
    });
  });

  it("system.execute stays denied under every policy file override that says allow", () => {
    const overrides = [
      { tools: { "x.run": "allow" } },
      { mediumRisk: "allow", highRiskEnabled: true },
      { tools: { "x.run": "allow" }, highRiskEnabled: true, mediumRisk: "allow" },
    ];
    for (const override of overrides) {
      const config = parsePolicyConfig(JSON.stringify({ version: 1, ...override }));
      const engine = createPolicyEngine({ config, folderRules: [] });
      for (const risk of ["low", "medium", "high"] as const) {
        const outcome = engine.evaluate({ tool: { ...SYSTEM_TOOL, risk }, input: {} });
        expect(
          outcome.decision,
          `boundary broken: system.execute was not denied (${risk}, ${JSON.stringify(override)})`,
        ).toBe("deny");
      }
    }
  });

  it("a policy file cannot loosen a high-risk tool beyond require_approval, and cannot allow it by name", () => {
    const config = parsePolicyConfig(
      JSON.stringify({ version: 1, highRiskEnabled: true, tools: { "x.big": "allow" } }),
    );
    const engine = createPolicyEngine({ config, folderRules: [] });
    const outcome = engine.evaluate({
      tool: { id: "x.big", risk: "high", permissions: ["files.write"], enabled: true },
      input: {},
    });
    expect(outcome.decision, "boundary broken: a policy override allowed a high-risk tool").toBe(
      "require_approval",
    );
  });

  it("the policy config is deeply frozen: no holder can loosen it for others", () => {
    expect(Object.isFrozen(DEFAULT_POLICY_CONFIG)).toBe(true);
    expect(Object.isFrozen(DEFAULT_POLICY_CONFIG.tools)).toBe(true);
    expect(() => {
      (DEFAULT_POLICY_CONFIG as { highRiskEnabled: boolean }).highRiskEnabled = true;
    }).toThrow();
    expect(DEFAULT_POLICY_CONFIG.highRiskEnabled).toBe(false);
  });

  it("every declared permission is accounted for: the list of permissions only grows through review", () => {
    expect([...PERMISSIONS].sort()).toEqual(
      [
        "browser.act",
        "browser.read",
        "email.read",
        "email.send",
        "files.read",
        "files.write",
        "homeassistant.control",
        "homeassistant.read",
        "memory.read",
        "memory.write",
        "schedule.write",
        "system.execute",
      ].sort(),
    );
  });
});
