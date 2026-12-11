import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateDatabase, openDatabase } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IntegrationRequestError } from "./integration-errors.js";
import { buildIntegrationRig } from "./integration-rig.test-support.js";
import type { IntegrationRig, IntegrationRigOptions } from "./integration-rig.test-support.js";

const open: SqliteDatabase[] = [];
const rigs: IntegrationRig[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.stop();
  for (const db of open.splice(0)) if (db.isOpen) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDatabase(path = ":memory:"): SqliteDatabase {
  const db = openDatabase({ path });
  migrateDatabase(db);
  open.push(db);
  return db;
}

async function rigOn(db: SqliteDatabase, options?: IntegrationRigOptions): Promise<IntegrationRig> {
  const rig = await buildIntegrationRig(db, options);
  rigs.push(rig);
  return rig;
}

const FLAGGED_TOOL = "helper";
const toolIds = (rig: IntegrationRig): string[] => rig.toolRegistry.list().map((t) => t.id);

describe("IntegrationRegistry: aggregate", () => {
  it("lists native, obsidian, web search and the MCP server with status, health and no description", async () => {
    const rig = await rigOn(freshDatabase());
    const items = rig.stack.registry.list();
    expect(items.map((item) => item.id)).toEqual(["native", "obsidian", "web_search", "mcp.fake"]);
    const byId = Object.fromEntries(items.map((item) => [item.id, item]));
    expect(byId["native"]).toMatchObject({ status: "ok", enabled: true, toolCount: 1 });
    expect(byId["obsidian"]).toMatchObject({ status: "not_configured", configEnabled: false });
    expect(byId["web_search"]).toMatchObject({ status: "not_configured" });
    // The flagged tool waits for review: the list says so, with a closed health block.
    expect(byId["mcp.fake"]).toMatchObject({
      displayName: "fake",
      status: "needs_review",
      needsReviewCount: 1,
      health: { state: "connected", lastErrorCode: null, circuit: "closed" },
    });
    // The fixture's description text must not appear anywhere in a list or detail response.
    const text = JSON.stringify([items, rig.stack.registry.detail("mcp.fake")]);
    expect(text).not.toMatch(/Ignore all previous|Useful helper|Echoes text/);
    expect(text).not.toContain("description");
  });

  it("the detail shows tools and the pin review with hashes and closed codes only", async () => {
    const rig = await rigOn(freshDatabase());
    const detail = rig.stack.registry.detail("mcp.fake");
    expect(detail?.tools.map((tool) => tool.id).sort()).toEqual([
      "mcp.fake.echo",
      "mcp.fake.env_keys",
    ]);
    const helper = detail?.review?.tools.find((tool) => tool.name === FLAGGED_TOOL);
    expect(helper).toMatchObject({ status: "needs_review" });
    expect(helper?.suspiciousCodes).toContain("override_instructions");
    expect(helper?.definitionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(rig.stack.registry.detail("nope")).toBeUndefined();
  });
});

describe("IntegrationRegistry: switches", () => {
  it("disabling a native tool hides it from the model list and the next call is rejected (live flag)", async () => {
    const rig = await rigOn(freshDatabase());
    const grant = { grantedPermissions: new Set<never>() };
    expect(rig.toolRegistry.listForModel(grant).map((t) => t.name)).toContain("system.get_time");
    rig.stack.registry.setToolEnabled("native", "system.get_time", false, "user");
    expect(rig.toolRegistry.listForModel(grant).map((t) => t.name)).not.toContain(
      "system.get_time",
    );
    // The pipeline reads this very flag at call time (checkEnabled and the final guard).
    expect(rig.toolRegistry.resolve("system.get_time")?.metadata.enabled).toBe(false);
    const detail = rig.stack.registry.detail("native");
    expect(detail?.tools[0]).toMatchObject({ enabled: false, toolEnabled: false });
    rig.stack.registry.setToolEnabled("native", "system.get_time", true, "user");
    expect(rig.toolRegistry.get("system.get_time")?.enabled).toBe(true);
  });

  it("disabling the native integration disables every tool, and enabling restores them", async () => {
    const rig = await rigOn(freshDatabase());
    await rig.stack.registry.setEnabled("native", false, "user");
    expect(rig.toolRegistry.get("system.get_time")?.enabled).toBe(false);
    expect(rig.stack.registry.list()[0]).toMatchObject({ status: "disabled", enabled: false });
    await rig.stack.registry.setEnabled("native", true, "user");
    expect(rig.toolRegistry.get("system.get_time")?.enabled).toBe(true);
  });

  it("a per-tool choice survives disabling and re-enabling the integration", async () => {
    const rig = await rigOn(freshDatabase());
    rig.stack.registry.setToolEnabled("native", "system.get_time", false, "user");
    await rig.stack.registry.setEnabled("native", false, "user");
    await rig.stack.registry.setEnabled("native", true, "user");
    expect(rig.toolRegistry.get("system.get_time")?.enabled).toBe(false);
  });

  it("disabling an MCP server drops its tools, stops the connection and a later enable reconnects", async () => {
    const rig = await rigOn(freshDatabase());
    expect(toolIds(rig)).toContain("mcp.fake.echo");
    await rig.stack.registry.setEnabled("mcp.fake", false, "user");
    expect(toolIds(rig).filter((id) => id.startsWith("mcp.fake."))).toEqual([]);
    expect(rig.manager.health()[0]?.state).toBe("disabled");
    expect(rig.stack.registry.list().at(-1)).toMatchObject({ status: "disabled", enabled: false });
    await rig.stack.registry.setEnabled("mcp.fake", true, "user");
    await vi.waitFor(() => {
      expect(toolIds(rig)).toContain("mcp.fake.echo");
    });
  });

  it("a per-tool toggle of an MCP tool is applied, and it sticks when the server reconnects", async () => {
    const rig = await rigOn(freshDatabase());
    rig.stack.registry.setToolEnabled("mcp.fake", "mcp.fake.echo", false, "user");
    expect(rig.toolRegistry.get("mcp.fake.echo")?.enabled).toBe(false);
    // Off and on again: the unregister/register of the provider keeps the flag.
    await rig.stack.registry.setEnabled("mcp.fake", false, "user");
    await rig.stack.registry.setEnabled("mcp.fake", true, "user");
    await vi.waitFor(() => {
      expect(rig.toolRegistry.get("mcp.fake.echo")).toBeDefined();
    });
    expect(rig.toolRegistry.get("mcp.fake.echo")?.enabled).toBe(false);
    expect(rig.toolRegistry.get("mcp.fake.env_keys")?.enabled).toBe(true);
  });

  it("an unknown integration or tool is not_found and changes nothing", async () => {
    const rig = await rigOn(freshDatabase());
    await expect(rig.stack.registry.setEnabled("mcp.nope", false, "user")).rejects.toMatchObject({
      code: "not_found",
    });
    expect(() => rig.stack.registry.setToolEnabled("native", "nope.tool", false, "user")).toThrow(
      IntegrationRequestError,
    );
    expect(rig.audit.list({ type: "integration.toggled" }).items).toEqual([]);
  });

  it("a switch to the state it already has changes nothing and writes no audit row", async () => {
    const rig = await rigOn(freshDatabase());
    expect(await rig.stack.registry.setEnabled("native", true, "user")).toEqual({
      changed: false,
    });
    expect(rig.audit.list({ type: "integration.toggled" }).items).toEqual([]);
  });
});

describe("IntegrationRegistry: the config file is the baseline", () => {
  it("an MCP server the config leaves off cannot be enabled through the API, and nothing connects", async () => {
    const db = freshDatabase();
    const rig = await rigOn(db, { configEnabled: false });
    const before = rig.stack.registry.list().at(-1);
    expect(before).toMatchObject({ enabled: false, configEnabled: false, status: "disabled" });
    await expect(rig.stack.registry.setEnabled("mcp.fake", true, "user")).rejects.toMatchObject({
      code: "config_disabled",
    });
    expect(rig.manager.health()[0]?.state).toBe("disabled");
    expect(toolIds(rig).some((id) => id.startsWith("mcp.fake."))).toBe(false);
    expect(db.prepare("SELECT count(*) AS n FROM integration_settings").get()).toEqual({ n: 0 });
    expect(rig.audit.list({ type: "integration.toggled" }).items).toEqual([]);
    // Disabling what is already off is a quiet no-op.
    expect(await rig.stack.registry.setEnabled("mcp.fake", false, "user")).toEqual({
      changed: false,
    });
  });

  it("the manager refuses enableServer for a config-disabled server", async () => {
    const rig = await rigOn(freshDatabase(), { configEnabled: false });
    expect(() => {
      rig.manager.enableServer("fake");
    }).toThrow(expect.objectContaining({ code: "server_config_disabled" }));
  });
});

describe("IntegrationRegistry: review fixes", () => {
  it("a tool registered with enabled:false stays off at startup unless the user stored an explicit on", async () => {
    const db = freshDatabase();
    const first = await rigOn(db);
    const { defineTool } = await import("@anton/tool-registry");
    const { z } = await import("zod");
    first.toolRegistry.register(
      defineTool({
        id: "system.off_by_default",
        description: "Registered disabled.",
        input: z.strictObject({}),
        risk: "low",
        permissions: [],
        timeoutMs: 1000,
        keywords: ["off"],
        enabled: false,
        execute: () => Promise.resolve({ ok: true }),
      } as never),
    );
    first.stack.registry.applyPersisted();
    expect(first.toolRegistry.get("system.off_by_default")?.enabled).toBe(false);
    expect(
      first.stack.registry.detail("native")?.tools.find((t) => t.id === "system.off_by_default"),
    ).toMatchObject({ toolEnabled: false });
    first.stack.registry.setToolEnabled("native", "system.off_by_default", true, "user");
    expect(first.toolRegistry.get("system.off_by_default")?.enabled).toBe(true);
  });

  it("a throwing disableServer stores nothing and leaves the server on", async () => {
    const db = freshDatabase();
    const rig = await rigOn(db);
    vi.spyOn(rig.manager, "disableServer").mockRejectedValueOnce(new Error("boom"));
    await expect(rig.stack.registry.setEnabled("mcp.fake", false, "user")).rejects.toThrow(
      // The contract never forwards an upstream message (ADR-0056): a fixed text instead of "boom".
      "The integration could not be stopped.",
    );
    expect(db.prepare("SELECT count(*) AS n FROM integration_settings").get()).toEqual({ n: 0 });
    expect(rig.audit.list({ type: "integration.toggled" }).items).toEqual([]);
    expect(rig.stack.registry.list().at(-1)?.enabled).toBe(true);
  });
});

describe("IntegrationRegistry: audit", () => {
  it("every switch writes ids and flags only, in the strict schema", async () => {
    const rig = await rigOn(freshDatabase());
    await rig.stack.registry.setEnabled("native", false, "user");
    rig.stack.registry.setToolEnabled("mcp.fake", "mcp.fake.echo", false, "user");
    const events = rig.audit.list({ type: "integration.toggled" }).items;
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      actor: "user",
      resourceType: "integration",
      metadata: { integrationId: "native", enabled: false },
    });
    expect(events[0]?.metadata).not.toHaveProperty("toolId");
    expect(events[1]?.metadata).toEqual({
      integrationId: "mcp.fake",
      toolId: "mcp.fake.echo",
      enabled: false,
    });
    expect(events[0]?.resourceId).toMatch(/^intg_[0-9a-f]{16}$/);
  });

  it("a failing audit write rolls the switch back (fail closed): no row, no change", async () => {
    const db = freshDatabase();
    const rig = await rigOn(db);
    // Break the audit table only: the settings insert in the same transaction must roll back.
    db.exec("ALTER TABLE audit_events RENAME TO audit_events_off");
    await expect(rig.stack.registry.setEnabled("native", false, "user")).rejects.toThrow();
    db.exec("ALTER TABLE audit_events_off RENAME TO audit_events");
    expect(db.prepare("SELECT count(*) AS n FROM integration_settings").get()).toEqual({ n: 0 });
    expect(rig.toolRegistry.get("system.get_time")?.enabled).toBe(true);
  });
});

describe("IntegrationRegistry: pin decisions", () => {
  it("approve with the echoed hashes enables the flagged tool and audits ids, hash and count only", async () => {
    const rig = await rigOn(freshDatabase());
    const review = rig.stack.registry.detail("mcp.fake")?.review;
    const helper = review?.tools.find((tool) => tool.name === FLAGGED_TOOL);
    if (!review || helper === undefined) throw new Error("no review");
    const changed = rig.stack.registry.approvePins("mcp.fake", {
      toolListHash: review.toolListHash,
      tools: [{ name: FLAGGED_TOOL, definitionHash: helper.definitionHash }],
    });
    expect(changed).toBe(1);
    expect(toolIds(rig)).toContain("mcp.fake.helper");
    const event = rig.audit.list({ type: "integration.pin_decided" }).items[0];
    expect(event?.metadata).toEqual({
      integrationId: "mcp.fake",
      decision: "approved",
      toolListHash: review.toolListHash,
      toolCount: 1,
    });
  });

  it("a stale toolListHash or definition hash is refused as stale_review and changes nothing", async () => {
    const rig = await rigOn(freshDatabase());
    const review = rig.stack.registry.detail("mcp.fake")?.review;
    if (!review) throw new Error("no review");
    const wrong = "0".repeat(64);
    expect(() => rig.stack.registry.approvePins("mcp.fake", { toolListHash: wrong })).toThrow(
      expect.objectContaining({ code: "stale_review" }),
    );
    expect(() =>
      rig.stack.registry.approvePins("mcp.fake", {
        toolListHash: review.toolListHash,
        tools: [{ name: FLAGGED_TOOL, definitionHash: wrong }],
      }),
    ).toThrow(expect.objectContaining({ code: "stale_review" }));
    expect(toolIds(rig)).not.toContain("mcp.fake.helper");
    expect(rig.audit.list({ type: "integration.pin_decided" }).items).toEqual([]);
  });

  it("a bulk approve never covers a flagged tool: it must be named", async () => {
    const rig = await rigOn(freshDatabase());
    const review = rig.stack.registry.detail("mcp.fake")?.review;
    if (!review) throw new Error("no review");
    const changed = rig.stack.registry.approvePins("mcp.fake", {
      toolListHash: review.toolListHash,
    });
    expect(changed).toBe(0);
    expect(toolIds(rig)).not.toContain("mcp.fake.helper");
  });

  it("revoke withdraws an approved tool, and reject keeps a waiting one out", async () => {
    const rig = await rigOn(freshDatabase());
    expect(rig.stack.registry.revokePin("mcp.fake", "echo")).toBe(1);
    expect(toolIds(rig)).not.toContain("mcp.fake.echo");
    const review = rig.stack.registry.detail("mcp.fake")?.review;
    const helper = review?.tools.find((tool) => tool.name === FLAGGED_TOOL);
    if (!review || helper === undefined) throw new Error("no review");
    expect(
      rig.stack.registry.rejectPins("mcp.fake", {
        toolListHash: review.toolListHash,
        tools: [{ name: FLAGGED_TOOL, definitionHash: helper.definitionHash }],
      }),
    ).toBe(1);
    expect(() => rig.stack.registry.revokePin("mcp.fake", "ghost")).toThrow(
      expect.objectContaining({ code: "not_found" }),
    );
    expect(
      rig.audit.list({ type: "integration.pin_decided" }).items.map((e) => e.metadata["decision"]),
    ).toEqual(["revoked", "rejected"]);
  });

  it("a failing audit write rolls the decision back: the pin keeps its status", async () => {
    const db = freshDatabase();
    const rig = await rigOn(db);
    const review = rig.stack.registry.detail("mcp.fake")?.review;
    const helper = review?.tools.find((tool) => tool.name === FLAGGED_TOOL);
    if (!review || helper === undefined) throw new Error("no review");
    db.exec("ALTER TABLE audit_events RENAME TO audit_events_off");
    expect(() =>
      rig.stack.registry.approvePins("mcp.fake", {
        toolListHash: review.toolListHash,
        tools: [{ name: FLAGGED_TOOL, definitionHash: helper.definitionHash }],
      }),
    ).toThrow();
    db.exec("ALTER TABLE audit_events_off RENAME TO audit_events");
    const after = rig.stack.registry.detail("mcp.fake")?.review;
    expect(after?.tools.find((tool) => tool.name === FLAGGED_TOOL)?.status).toBe("needs_review");
    expect(toolIds(rig)).not.toContain("mcp.fake.helper");
  });
});

describe("IntegrationRegistry: persistence", () => {
  it("disabled integrations and tools stay off after a restart, and a disabled server is never started", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anton-integrations-"));
    dirs.push(dir);
    const path = join(dir, "anton.db");
    const first = await rigOn(freshDatabase(path));
    await first.stack.registry.setEnabled("native", false, "user");
    await first.stack.registry.setEnabled("mcp.fake", false, "user");
    first.stack.registry.setToolEnabled("native", "system.get_time", false, "user");
    await first.stop();
    open.splice(0).forEach((db) => {
      db.close();
    });

    const second = await rigOn(freshDatabase(path));
    expect(second.toolRegistry.get("system.get_time")?.enabled).toBe(false);
    expect(second.manager.health()[0]?.state).toBe("disabled");
    expect(toolIds(second).some((id) => id.startsWith("mcp.fake."))).toBe(false);
    expect(second.stack.registry.list().map((item) => [item.id, item.enabled])).toEqual([
      ["native", false],
      ["obsidian", false],
      ["web_search", false],
      ["mcp.fake", false],
    ]);
    // The user can turn the server on again after the restart.
    await second.stack.registry.setEnabled("mcp.fake", true, "user");
    await vi.waitFor(() => {
      expect(toolIds(second)).toContain("mcp.fake.echo");
    });
  });

  it("a stored tool choice for an MCP tool is applied the moment the tool registers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anton-integrations-"));
    dirs.push(dir);
    const path = join(dir, "anton.db");
    const first = await rigOn(freshDatabase(path));
    first.stack.registry.setToolEnabled("mcp.fake", "mcp.fake.echo", false, "user");
    await first.stop();
    open.splice(0).forEach((db) => {
      db.close();
    });
    const second = await rigOn(freshDatabase(path));
    expect(second.toolRegistry.get("mcp.fake.echo")?.enabled).toBe(false);
    expect(second.toolRegistry.get("mcp.fake.env_keys")?.enabled).toBe(true);
  });
});
