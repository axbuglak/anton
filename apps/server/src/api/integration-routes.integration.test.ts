import { describe, expect, it } from "vitest";
import { createSqliteAuditLog } from "@anton/database";
import { integrationListSchema, integrationDetailSchema } from "@anton/shared";
import { integrationApiFor } from "../integrations/integration-rig.test-support.js";
import { expectApiError, useApiHarness } from "./api-test-harness.js";

const start = useApiHarness();

const BASE = "/api/v1/integrations";

describe("integration routes (no MCP server wired)", () => {
  it("lists integrations and serves the detail, strictly shaped", async () => {
    const harness = await start({ integrations: integrationApiFor });
    const list = await harness.json("GET", BASE);
    expect(list.status).toBe(200);
    const parsed = integrationListSchema.parse(list.body);
    expect(parsed.items.map((item) => item.id)).toEqual(["native", "obsidian", "web_search"]);
    const detail = await harness.json("GET", `${BASE}/native`);
    const native = integrationDetailSchema.parse(detail.body);
    expect(native.tools.map((tool) => tool.id)).toEqual(["system.get_time"]);
    expect(native.review).toBeNull();
    expect(detail.text).not.toContain("description");
  });

  it("an unknown id is 404 with a fixed text, and a malformed id is a validation failure", async () => {
    const harness = await start({ integrations: integrationApiFor });
    expectApiError(await harness.json("GET", `${BASE}/mcp.ghost`), 404, "not_found");
    expectApiError(await harness.json("GET", `${BASE}/NOT%20VALID`), 400, "validation_failed");
    expectApiError(await harness.json("POST", `${BASE}/mcp.ghost/disable`, {}), 404, "not_found");
  });

  it("disable and enable a tool and an integration, and the change is audited", async () => {
    const harness = await start({ integrations: integrationApiFor });
    expect(
      (await harness.json("POST", `${BASE}/native/tools/system.get_time/disable`, {})).status,
    ).toBe(200);
    let detail = integrationDetailSchema.parse((await harness.json("GET", `${BASE}/native`)).body);
    expect(detail.tools[0]).toMatchObject({ enabled: false, toolEnabled: false });
    expect(
      (await harness.json("POST", `${BASE}/native/tools/system.get_time/enable`, {})).status,
    ).toBe(200);
    expect((await harness.json("POST", `${BASE}/native/disable`, {})).status).toBe(200);
    detail = integrationDetailSchema.parse((await harness.json("GET", `${BASE}/native`)).body);
    expect(detail).toMatchObject({ enabled: false, status: "disabled" });
    const audit = createSqliteAuditLog(harness.database, {
      clock: { now: () => new Date() },
      ids: { next: () => "aud_unused" },
    });
    expect(
      audit.list({ type: "integration.toggled" }).items.map((e) => e.metadata["enabled"]),
    ).toEqual([false, true, false]);
  });

  it("an integration the config does not provide cannot be enabled (409 integration_config_disabled)", async () => {
    const harness = await start({ integrations: integrationApiFor });
    expectApiError(
      await harness.json("POST", `${BASE}/obsidian/enable`, {}),
      409,
      "integration_config_disabled",
    );
  });

  it("a body with extra fields is refused (strict), and the actor is never taken from the body", async () => {
    const harness = await start({ integrations: integrationApiFor });
    expectApiError(
      await harness.json("POST", `${BASE}/native/disable`, { actor: "model", enabled: true }),
      400,
      "validation_failed",
    );
    expectApiError(
      await harness.json("POST", `${BASE}/native/pins/approve`, { toolListHash: "nope" }),
      400,
      "validation_failed",
    );
  });

  it("pin decisions on a non-MCP integration are not_found", async () => {
    const harness = await start({ integrations: integrationApiFor });
    expectApiError(
      await harness.json("POST", `${BASE}/native/pins/approve`, { toolListHash: "a".repeat(64) }),
      404,
      "not_found",
    );
    expectApiError(
      await harness.json("POST", `${BASE}/native/pins/revoke`, { toolName: "x" }),
      404,
      "not_found",
    );
  });

  it("a repeated tool name in a pin decision is a validation failure", async () => {
    const harness = await start({ integrations: integrationApiFor });
    const entry = { name: "echo", definitionHash: "a".repeat(64) };
    expectApiError(
      await harness.json("POST", `${BASE}/mcp.fake/pins/approve`, {
        toolListHash: "b".repeat(64),
        tools: [entry, { ...entry, definitionHash: "c".repeat(64) }],
      }),
      400,
      "validation_failed",
    );
  });

  it("the 31st change in a minute from one session is 429 too_many_requests, and reads are not limited", async () => {
    const harness = await start({ integrations: integrationApiFor });
    for (let i = 0; i < 30; i += 1) {
      expect(
        (await harness.json("POST", `${BASE}/native/tools/system.get_time/disable`, {})).status,
      ).toBe(200);
    }
    const limited = await harness.json("POST", `${BASE}/native/tools/system.get_time/enable`, {});
    expectApiError(limited, 429, "too_many_requests");
    expect(limited.headers["retry-after"]).toBeDefined();
    expect((await harness.json("GET", BASE)).status).toBe(200);
  });
});
