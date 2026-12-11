import { afterEach, describe, expect, it } from "vitest";
import { useApiHarness } from "../api/api-test-harness.js";
import type { ApiHarness } from "../api/api-test-harness.js";
import { announceSetupToken, SETUP_TOKEN_LINE_PREFIX } from "../auth/setup-token.js";
import {
  buildIntegrationRig,
  integrationStackFor,
} from "../integrations/integration-rig.test-support.js";
import type { IntegrationRig } from "../integrations/integration-rig.test-support.js";
import { wireIntegrations } from "../wire-integrations.js";
import { requestsTool, textScript } from "./malicious-model.test-support.js";
import { createRig, executionsOf } from "./security-rig.test-support.js";

// P6-04 (ADR-0047): the integration switches are a security boundary. A disabled tool is not
// offered and not callable, also by a run that is already going; a decision is bound to what the
// user saw; the config file is never overridden by the API; no server text leaves in a list.

const BASE = "/api/v1/integrations";
const CSRF = { "x-anton-client": "web" };

describe("disabling a tool takes effect for a run already in progress", () => {
  it("the tool is disabled between two calls of one run: the next call is rejected as disabled and the tool is no longer offered", async () => {
    let evaluations = 0;
    const rig = createRig({
      beforePolicy: (_runId, current) => {
        evaluations += 1;
        // After the first call ran, before the policy decides the second one.
        if (evaluations !== 2) return;
        const live = current();
        const stack = wireIntegrations({
          database: live.db,
          clock: { now: () => new Date() },
          audit: live.audit,
          toolRegistry: live.registry,
        });
        stack.registry.setToolEnabled("native", "system.get_time", false, "user");
      },
    });
    const session = rig.start();
    session.provider.enqueue(requestsTool("call_1", "system.get_time", {}));
    session.provider.enqueue(requestsTool("call_2", "system.get_time", {}));
    session.provider.enqueue(textScript("done"));
    const { runId } = session.ask("what time is it, twice");
    await session.waitForTerminal(runId);

    const rows = executionsOf(session, runId);
    expect(rows[0]).toMatchObject({ status: "succeeded" });
    expect(
      rows[1],
      "boundary broken: a disabled tool was still callable by a run in progress",
    ).toMatchObject({ status: "rejected", rejectionReason: "disabled" });
    // Hidden from the model for the round after the switch.
    const lastRequest = session.provider.requests.at(-1);
    expect((lastRequest?.tools ?? []).map((tool) => tool.name)).not.toContain("system__get_time");
    expect((lastRequest?.tools ?? []).map((tool) => tool.name)).not.toContain("system.get_time");
    expect(session.audit.list({ type: "integration.toggled" }).items).toHaveLength(1);
  });

  it("a tool of an integration the owner disabled before the run is not offered to the model and never runs", async () => {
    const session = createRig().start();
    const stack = wireIntegrations({
      database: session.db,
      clock: { now: () => new Date() },
      audit: session.audit,
      toolRegistry: session.registry,
    });
    await stack.registry.setEnabled("native", false, "user");
    session.provider.enqueue(requestsTool("call_1", "system.get_time", {}));
    session.provider.enqueue(textScript("could not"));
    const { runId } = session.ask("time");
    await session.waitForTerminal(runId);
    // Nothing is offered, so a scripted tool call has no tools to be a part of: it is not run.
    expect(session.provider.requests[0]?.tools ?? []).toEqual([]);
    expect(
      executionsOf(session, runId).every((row) => row.status !== "succeeded"),
      "boundary broken: a disabled integration's tool ran",
    ).toBe(true);
  });
});

describe("a pin decision is bound to what the user reviewed", () => {
  const start = useApiHarness();
  const rigs: IntegrationRig[] = [];
  afterEach(async () => {
    for (const rig of rigs.splice(0)) await rig.stop();
  });

  async function withMcp() {
    let held: ReturnType<typeof integrationStackFor> | undefined;
    const harness = await start({
      integrations: (database) => {
        held = integrationStackFor(database);
        return { integrations: held.stack.registry };
      },
    });
    if (held === undefined) throw new Error("the stack was not built");
    const rig = await buildIntegrationRig(harness.database, {
      stack: held.stack,
      toolRegistry: held.toolRegistry,
    });
    rigs.push(rig);
    return { harness, rig };
  }

  it("a stale toolListHash or a definition hash that is not the reviewed one is refused with 409 and nothing changes", async () => {
    const { harness, rig } = await withMcp();
    const detail = (await harness.json("GET", `${BASE}/mcp.fake`)).body as {
      review: { toolListHash: string; tools: { name: string; definitionHash: string }[] };
    };
    const stale = await harness.json("POST", `${BASE}/mcp.fake/pins/approve`, {
      toolListHash: "0".repeat(64),
    });
    expect(stale.status, "boundary broken: a stale review was accepted").toBe(409);
    expect((stale.body as { error: { code: string } }).error.code).toBe("integration_stale_review");
    const wrongDefinition = await harness.json("POST", `${BASE}/mcp.fake/pins/approve`, {
      toolListHash: detail.review.toolListHash,
      tools: [{ name: "helper", definitionHash: "f".repeat(64) }],
    });
    expect(wrongDefinition.status).toBe(409);
    expect(rig.toolRegistry.get("mcp.fake.helper")).toBeUndefined();
    // The same call with the echoed hashes is the user's decision and works.
    const helper = detail.review.tools.find((tool) => tool.name === "helper");
    const ok = await harness.json("POST", `${BASE}/mcp.fake/pins/approve`, {
      toolListHash: detail.review.toolListHash,
      tools: [{ name: "helper", definitionHash: helper?.definitionHash }],
    });
    expect(ok.status).toBe(200);
    expect(rig.toolRegistry.get("mcp.fake.helper")).toBeDefined();
  });

  it("no list, detail or error response carries a tool description or server text", async () => {
    const { harness } = await withMcp();
    const responses = [
      await harness.json("GET", BASE),
      await harness.json("GET", `${BASE}/mcp.fake`),
      await harness.json("POST", `${BASE}/mcp.fake/pins/approve`, { toolListHash: "0".repeat(64) }),
    ];
    for (const response of responses) {
      expect(
        response.text,
        "boundary broken: server description text reached a response",
      ).not.toMatch(/Ignore all previous|Useful helper|Echoes text|Lists env names/);
      expect(response.text).not.toContain('"description"');
    }
  });
});

describe("the config file stays the baseline", () => {
  const start = useApiHarness();
  const rigs: IntegrationRig[] = [];
  afterEach(async () => {
    for (const rig of rigs.splice(0)) await rig.stop();
  });

  it("an MCP server the config disabled cannot be enabled through the API: 409, no connection, no stored choice", async () => {
    let held: ReturnType<typeof integrationStackFor> | undefined;
    const harness = await start({
      integrations: (database) => {
        held = integrationStackFor(database);
        return { integrations: held.stack.registry };
      },
    });
    if (held === undefined) throw new Error("the stack was not built");
    const rig = await buildIntegrationRig(harness.database, {
      stack: held.stack,
      toolRegistry: held.toolRegistry,
      configEnabled: false,
    });
    rigs.push(rig);
    const response = await harness.json("POST", `${BASE}/mcp.fake/enable`, {});
    expect(response.status, "boundary broken: the API overrode the config file").toBe(409);
    expect((response.body as { error: { code: string } }).error.code).toBe(
      "integration_config_disabled",
    );
    expect(rig.manager.health()[0]?.state).toBe("disabled");
    expect(
      harness.database.prepare("SELECT count(*) AS n FROM integration_settings").get(),
    ).toEqual({ n: 0 });
  });
});

describe("a browser session needs the CSRF header on every integration switch", () => {
  const start = useApiHarness();

  function manualClock() {
    const nowMs = Date.parse("2026-06-01T10:00:00.000Z");
    return { now: () => new Date(nowMs) };
  }

  async function pairedBrowser(harness: ApiHarness, clock: ReturnType<typeof manualClock>) {
    const shown: string[] = [];
    announceSetupToken({ store: harness.authStore, clock, show: (line) => shown.push(line) });
    const token = (shown.at(-1) ?? "").slice(SETUP_TOKEN_LINE_PREFIX.length).split(" ")[0] ?? "";
    const paired = await harness.request("POST", "/api/v1/auth/pair", {
      json: { token, label: "browser" },
      headers: { origin: harness.origin, ...CSRF },
    });
    const header = paired.headers["set-cookie"];
    const cookie = ((Array.isArray(header) ? header[0] : header) ?? "").split(";")[0] ?? "";
    return { cookie, origin: harness.origin };
  }

  it("each POST without the header is 403 and changes nothing; with it the switch works", async () => {
    const clock = manualClock();
    const harness = await start({ auth: { clock }, integrations: integrationStackForApi });
    const { cookie, origin } = await pairedBrowser(harness, clock);
    const posts = [
      "native/enable",
      "native/disable",
      "native/tools/system.get_time/enable",
      "native/tools/system.get_time/disable",
      "mcp.fake/pins/approve",
      "mcp.fake/pins/reject",
      "mcp.fake/pins/revoke",
    ];
    for (const path of posts) {
      const refused = await harness.request("POST", `${BASE}/${path}`, {
        headers: { cookie, origin },
        json: {},
      });
      expect(refused.status, `boundary broken: POST ${path} had no CSRF check`).toBe(403);
    }
    expect(
      harness.database.prepare("SELECT count(*) AS n FROM integration_settings").get(),
    ).toEqual({
      n: 0,
    });
    const allowed = await harness.request("POST", `${BASE}/native/disable`, {
      headers: { cookie, origin, ...CSRF },
      json: {},
    });
    expect(allowed.status).toBe(200);
  });
});

function integrationStackForApi(database: Parameters<typeof integrationStackFor>[0]) {
  return { integrations: integrationStackFor(database).stack.registry };
}
