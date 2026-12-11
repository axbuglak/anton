import { describe, expect, it } from "vitest";
import { runIntegrationContractTests } from "@anton/tool-registry";
import type { IntegrationContractHarness, IntegrationFixture } from "@anton/tool-registry";
import { HOME_ASSISTANT_TRUST_LABEL } from "./tools.js";
import { TEST_TOKEN, flush } from "./testing/fake-home-assistant.js";
import { buildRig, config, runTool, startRig } from "./testing/harness.js";

// The shared contract suite, over the mocked Home Assistant (P7-06, P7-08).

function fixtureFor(configValue: unknown): Promise<IntegrationFixture> {
  const rig = buildRig({ config: configValue });
  return Promise.resolve({
    integration: rig.ha.integration,
    registry: rig.registry,
    openResources: () => rig.server.open + rig.scheduler.pending(),
    settle: () => flush(),
    dispose: () => Promise.resolve(),
  });
}

const harness: IntegrationContractHarness = {
  create: () => fixtureFor(config()),
  createWithConfig: (value) => fixtureFor(value),
  invalidConfigs: [
    { config: config({ token: "short canary-tok" }), canary: "canary-tok" },
    { config: config({ url: "https://canary-user:pw@ha.example.com" }), canary: "canary-user" },
    { config: config({ extra: "canary-extra-1" }), canary: "canary-extra-1" },
    { config: config({ entities: { "canary-bad": { read: true } } }), canary: "canary-bad" },
  ],
  secrets: [TEST_TOKEN],
  mockedApi: {
    description: "get_state reads a cached state and call_service reaches the fake server",
    run: async (fixture) => {
      const tool = fixture.registry.resolve("homeassistant.get_state");
      const parsed = tool?.implementation.parseInput({ entityId: "light.kitchen" });
      if (parsed === undefined || !parsed.ok) throw new Error("input rejected");
      const result = await tool?.implementation.execute(parsed.value, {
        runId: "run_1",
        conversationId: "conv_1",
        signal: new AbortController().signal,
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        },
        clock: { now: () => new Date("2026-12-11T10:00:00.000Z") },
      });
      expect(JSON.stringify(result)).toContain(HOME_ASSISTANT_TRUST_LABEL);
    },
  },
};

runIntegrationContractTests("home assistant", harness, { describe, it });

describe("home assistant tools through the integration", () => {
  it("get_state reads an allowed entity and marks the result as external data", async () => {
    const rig = buildRig();
    await startRig(rig);
    const outcome = await runTool(rig, "homeassistant.get_state", {
      entityId: "sensor.living_room_temperature",
    });
    expect(outcome).toMatchObject({
      parsed: true,
      result: {
        status: "ok",
        trust: HOME_ASSISTANT_TRUST_LABEL,
        entity: { state: "21.5", unit: "C", deviceClass: "temperature" },
      },
    });
    await rig.ha.integration.stop();
  });

  it("an entity that exists but is not allowed looks exactly like one that does not exist", async () => {
    const rig = buildRig();
    await startRig(rig);
    const hidden = await runTool(rig, "homeassistant.get_state", { entityId: "camera.garden" });
    const missing = await runTool(rig, "homeassistant.get_state", { entityId: "camera.nothing" });
    expect(hidden).toEqual(missing);
    expect(hidden).toMatchObject({ result: { status: "not_available" } });
    // Even with Home Assistant down, the answer for a non-listed entity does not change.
    rig.server.last.serverClose();
    const hiddenDown = await runTool(rig, "homeassistant.get_state", { entityId: "camera.garden" });
    expect(hiddenDown).toEqual(missing);
    await rig.ha.integration.stop();
  });

  it("an unlisted pair and a listed pair with bad data give the very same failure", async () => {
    const rig = buildRig();
    await startRig(rig);
    const unlisted = await runTool(rig, "homeassistant.call_service", {
      entityId: "camera.garden",
      service: "turn_on",
    });
    const badData = await runTool(rig, "homeassistant.call_service", {
      entityId: "light.kitchen",
      service: "turn_on",
      data: { evil: 1 },
    });
    const badService = await runTool(rig, "homeassistant.call_service", {
      entityId: "light.kitchen",
      service: "toggle",
    });
    expect(unlisted).toEqual(badData);
    expect(unlisted).toEqual(badService);
    await rig.ha.integration.stop();
  });

  it("a notify rule still fires when the rate limit drops the dispatcher event", async () => {
    const rig = buildRig({
      config: config({
        entities: { "sensor.t": { read: true, services: [] } },
        notify: [{ id: "hot", entityId: "sensor.t", above: 30 }],
      }),
      states: [{ entityId: "sensor.t", state: "20" }],
    });
    await startRig(rig);
    for (let index = 0; index < 40; index += 1) {
      rig.server.changeState(
        {
          entityId: "sensor.t",
          state: index % 2 === 0 ? "20" : "21",
          lastUpdated: `u${String(index)}`,
          contextId: `c${String(index)}`,
        },
        "20",
      );
    }
    rig.server.changeState(
      { entityId: "sensor.t", state: "35", lastUpdated: "hot", contextId: "hot" },
      "21",
    );
    await flush(40);
    expect(rig.dispatched.length).toBeLessThan(41);
    // Over the limit the dispatcher event is dropped, but the 21 -> 35 transition still fires.
    expect(rig.fired).toEqual([{ ruleId: "hot", entityId: "sensor.t" }]);
    await rig.ha.integration.stop();
  });

  it("call_service is refused at parse time for a service or entity that is not allowed", async () => {
    const rig = buildRig();
    await startRig(rig);
    const cases: [string, string][] = [
      ["light.kitchen", "toggle"],
      ["sensor.living_room_temperature", "turn_on"],
      ["camera.garden", "turn_on"],
      ["switch.read_only", "turn_on"],
      ["light.unknown", "turn_on"],
    ];
    for (const [entityId, service] of cases) {
      const outcome = await runTool(rig, "homeassistant.call_service", { entityId, service });
      expect(outcome.parsed, `${entityId} ${service}`).toBe(false);
    }
    expect(rig.server.serviceCalls).toHaveLength(0);
    await rig.ha.integration.stop();
  });

  it("call_service runs an allowed service with bounded data", async () => {
    const rig = buildRig();
    await startRig(rig);
    const outcome = await runTool(rig, "homeassistant.call_service", {
      entityId: "light.kitchen",
      service: "turn_on",
      data: { brightness_pct: 40 },
    });
    expect(outcome).toMatchObject({ parsed: true, result: { status: "ok" } });
    expect(rig.server.serviceCalls[0]).toMatchObject({
      domain: "light",
      service: "turn_on",
      service_data: { brightness_pct: 40 },
      target: { entity_id: "light.kitchen" },
    });
    await rig.ha.integration.stop();
  });

  it.each([
    ["an unknown key", { evil: 1 }],
    ["a smuggled target", { entity_id: "lock.front_door" }],
    ["a nested object", { brightness: { deep: 1 } }],
    ["a string where a number belongs", { brightness_pct: "40" }],
    ["a number out of range", { brightness_pct: 400 }],
    ["not a finite number", { brightness_pct: Number.POSITIVE_INFINITY }],
    ["NaN", { temperature: Number.NaN }],
    ["a color list of the wrong size", { rgb_color: [1, 2] }],
    ["a long string", { effect: "x".repeat(200) }],
    ["a string with markup", { effect: "<script>" }],
  ])("service data with %s is refused", async (_name, data) => {
    const rig = buildRig();
    await startRig(rig);
    const outcome = await runTool(rig, "homeassistant.call_service", {
      entityId: "light.kitchen",
      service: "turn_on",
      data,
    });
    expect(outcome.parsed).toBe(false);
    expect(rig.server.serviceCalls).toHaveLength(0);
    await rig.ha.integration.stop();
  });

  it("unavailable Home Assistant gives a fixed degraded message and degraded health", async () => {
    const rig = buildRig();
    await startRig(rig);
    rig.server.refuse = true;
    rig.server.last.serverClose();
    const outcome = await runTool(rig, "homeassistant.call_service", {
      entityId: "light.kitchen",
      service: "turn_on",
    });
    expect(outcome).toMatchObject({
      result: { status: "unavailable", message: "Home Assistant is unreachable." },
    });
    expect(rig.ha.integration.health()).toMatchObject({
      status: "degraded",
      errorCode: "unavailable",
      detail: { state: "reconnecting" },
    });
    // The tool stays offered while degraded (ADR-0056): only `error` hides it.
    await rig.ha.integration.stop();
  });

  it("a rejected token is error health with the closed auth_failed code", async () => {
    const rig = buildRig({ config: config({ token: "another-token-0123456789abcdef" }) });
    await startRig(rig);
    expect(rig.ha.integration.health()).toMatchObject({
      status: "error",
      errorCode: "auth_failed",
      detail: { state: "auth_failed" },
    });
    await rig.ha.integration.stop();
  });

  it("never puts the token in health, logs, errors or tool output", async () => {
    const rig = buildRig({ config: config({ token: "another-token-0123456789abcdef" }) });
    await startRig(rig);
    const text = JSON.stringify([
      rig.ha.integration.health(),
      await rig.ha.integration.healthCheck(),
      rig.warnings,
      await runTool(rig, "homeassistant.get_state", { entityId: "light.kitchen" }),
      rig.registry.list(),
    ]);
    expect(text).not.toContain("another-token-0123456789abcdef");
    expect(text).not.toContain(TEST_TOKEN);
    await rig.ha.integration.stop();
  });

  it("disable closes the socket and cancels timers, and enable reconnects", async () => {
    const rig = buildRig();
    await startRig(rig);
    expect(rig.server.open).toBe(1);
    await rig.ha.integration.stop();
    expect(rig.server.open).toBe(0);
    expect(rig.scheduler.pending()).toBe(0);
    rig.scheduler.advance(10 * 60_000);
    await flush();
    expect(rig.server.created).toHaveLength(1);
    await startRig(rig);
    expect(rig.server.open).toBe(1);
    expect(rig.ha.integration.health().status).toBe("ok");
    await rig.ha.integration.stop();
  });
});
