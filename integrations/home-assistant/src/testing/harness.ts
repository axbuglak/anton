import type { ToolContext } from "@anton/tool-registry";
import { createToolRegistry } from "@anton/tool-registry";
import type { ToolRegistry } from "@anton/tool-registry";
import { createHomeAssistantIntegration } from "../integration.js";
import type { HomeAssistantIntegration, HomeAssistantIntegrationDeps } from "../integration.js";
import {
  FakeHomeAssistant,
  TEST_TOKEN,
  TEST_URL,
  createManualScheduler,
  flush,
} from "./fake-home-assistant.js";
import type { FakeStateInput, ManualScheduler } from "./fake-home-assistant.js";

export const NOW = new Date("2026-12-11T10:00:00.000Z");
export const testClock = { now: () => NOW };

export const ENTITIES = {
  "light.kitchen": { read: true, services: ["turn_on", "turn_off"] },
  "lock.front_door": { read: true, services: ["unlock", "lock"] },
  "sensor.living_room_temperature": { read: true, services: [] },
  "switch.read_only": { read: true, services: [] },
};

export const DEFAULT_STATES: FakeStateInput[] = [
  { entityId: "light.kitchen", state: "on", attributes: { friendly_name: "Kitchen light" } },
  { entityId: "lock.front_door", state: "locked", attributes: { friendly_name: "Front door" } },
  {
    entityId: "sensor.living_room_temperature",
    state: "21.5",
    attributes: { unit_of_measurement: "C", device_class: "temperature" },
  },
  // Exists in Home Assistant but is NOT on the allowlist.
  { entityId: "camera.garden", state: "idle", attributes: { friendly_name: "Garden camera" } },
];

export interface Rig {
  readonly ha: HomeAssistantIntegration;
  readonly server: FakeHomeAssistant;
  readonly scheduler: ManualScheduler;
  readonly registry: ToolRegistry;
  readonly warnings: string[];
  readonly fired: { ruleId: string; entityId: string }[];
  readonly dispatched: unknown[];
}

export function config(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { url: TEST_URL, token: TEST_TOKEN, entities: ENTITIES, notify: [], ...extra };
}

export function buildRig(
  options: {
    config?: unknown;
    states?: FakeStateInput[];
    deps?: Partial<HomeAssistantIntegrationDeps>;
  } = {},
): Rig {
  const server = new FakeHomeAssistant({
    token: TEST_TOKEN,
    states: options.states ?? DEFAULT_STATES,
  });
  const scheduler = createManualScheduler();
  const warnings: string[] = [];
  const fired: { ruleId: string; entityId: string }[] = [];
  const dispatched: unknown[] = [];
  const ha = createHomeAssistantIntegration({
    config: options.config ?? config(),
    clock: testClock,
    createSocket: server.createSocket,
    scheduler,
    backoffBaseMs: 1_000,
    backoffMaxMs: 8_000,
    requestTimeoutMs: 5_000,
    handshakeTimeoutMs: 5_000,
    logger: {
      warn: (fields, message) => {
        warnings.push(JSON.stringify([fields, message]));
      },
    },
    dispatchEvent: (event) => {
      dispatched.push(event);
      return Promise.resolve();
    },
    onRuleFired: (match) => fired.push({ ...match }),
    ...options.deps,
  });
  const registry = createToolRegistry();
  ha.integration.tools.register(registry);
  return { ha, server, scheduler, registry, warnings, fired, dispatched };
}

export async function startRig(rig: Rig): Promise<void> {
  await rig.ha.integration.start();
  await flush();
}

export function toolContext(): ToolContext {
  return {
    runId: "run_1",
    conversationId: "conv_1",
    signal: new AbortController().signal,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    clock: testClock,
  };
}

/** Parses like the pipeline does, then runs the tool. A parse failure is returned, not thrown. */
export async function runTool(
  rig: Rig,
  id: string,
  args: Record<string, unknown>,
): Promise<{ parsed: false; issues: unknown } | { parsed: true; result: unknown }> {
  const tool = rig.registry.resolve(id);
  if (tool === undefined) throw new Error(`tool ${id} is not registered`);
  const parsed = tool.implementation.parseInput(args);
  if (!parsed.ok) return { parsed: false, issues: parsed.issues };
  return { parsed: true, result: await tool.implementation.execute(parsed.value, toolContext()) };
}
