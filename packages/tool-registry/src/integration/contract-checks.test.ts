import { describe, expect, it } from "vitest";
import { z } from "zod";
import { integrationContractChecks } from "./contract-checks.js";
import type { IntegrationContractHarness, IntegrationFixture } from "./contract-checks.js";
import { createIntegration } from "./create-integration.js";
import type { IntegrationBehavior } from "./integration.js";
import { createToolRegistry } from "../tool-registry.js";
import { createToolSet } from "./tool-set.js";
import { buildFakeTool } from "../testing/fake-tools.js";

const clock = { now: () => new Date("2026-12-11T10:00:00.000Z") };
const SECRET = "tok-secret-canary-0001";

// The suite is only worth having if it FAILS a broken integration. These harnesses are
// deliberately broken in one way each.
function harness(
  behavior: (leak: { handles: number }) => Partial<IntegrationBehavior>,
  overrides: Partial<IntegrationContractHarness> = {},
): IntegrationContractHarness {
  const create = (config: unknown): Promise<IntegrationFixture> => {
    const leak = { handles: 0 };
    const registry = createToolRegistry();
    const integration = createIntegration({
      id: "broken",
      displayName: "Broken",
      configSchema: z.strictObject({ token: z.string().min(8) }),
      config,
      clock,
      build: () => ({
        tools: createToolSet([
          buildFakeTool({ id: "broken.read", description: "reads", permissions: ["memory.read"] }),
        ]),
        permissions: ["memory.read"],
        ...behavior(leak),
      }),
    });
    return Promise.resolve({
      integration,
      registry,
      openResources: () => leak.handles,
      dispose: () => Promise.resolve(),
    });
  };
  return {
    create: () => create({ token: SECRET }),
    createWithConfig: (config) => create(config),
    invalidConfigs: [{ config: { token: "short", extra: "canary-cfg-1" }, canary: "canary-cfg-1" }],
    secrets: [SECRET],
    mockedApi: { description: "fake", run: () => Promise.resolve() },
    ...overrides,
  };
}

async function failures(h: IntegrationContractHarness): Promise<string[]> {
  const failed: string[] = [];
  for (const check of integrationContractChecks(h)) {
    try {
      await check.run();
    } catch {
      failed.push(check.name);
    }
  }
  return failed;
}

describe("the integration contract suite", () => {
  it("passes a well-behaved integration", async () => {
    expect(await failures(harness(() => ({})))).toEqual([]);
  });

  it("fails an integration whose stop leaks a handle", async () => {
    const failed = await failures(
      harness((leak) => ({
        start: () => {
          leak.handles += 1;
        },
        stop: () => undefined,
      })),
    );
    expect(failed).toContain("stop releases every resource and a restart reopens them");
  });

  it("fails an integration whose health leaks a secret", async () => {
    const failed = await failures(
      harness(
        () => ({
          health: () => ({
            status: "ok",
            errorCode: null,
            detail: { state: "ready", circuit: null, inFlightCalls: null, failedAttempts: null },
          }),
        }),
        { secrets: ["ready"] },
      ),
    );
    expect(failed).toContain("reports health in the closed shape, before start and while running");
  });

  it("fails an integration whose tool needs an undeclared permission", async () => {
    const failed = await failures(harness(() => ({ permissions: [] })));
    expect(failed).toContain("its tools carry permissions and risk inside the declared set");
  });

  it("fails a harness that gives no invalid config, so the case cannot be skipped", async () => {
    const failed = await failures(harness(() => ({}), { invalidConfigs: [] }));
    expect(failed).toContain("rejects bad config without echoing any value");
  });

  it("fails a harness whose mocked-API test is unnamed", async () => {
    const failed = await failures(
      harness(() => ({}), { mockedApi: { description: " ", run: () => Promise.resolve() } }),
    );
    expect(failed).toContain("runs its mocked-API test");
  });

  it("fails a mocked-API test that throws", async () => {
    const failed = await failures(
      harness(() => ({}), {
        mockedApi: { description: "x", run: () => Promise.reject(new Error("assertion")) },
      }),
    );
    expect(failed).toContain("runs its mocked-API test");
  });

  it("fails a side-effect tool declared low risk", async () => {
    const failed = await failures(
      harness(() => ({
        permissions: ["files.write"],
        tools: createToolSet([
          buildFakeTool({
            id: "broken.write",
            description: "writes",
            permissions: ["files.write"],
            risk: "low",
          }),
        ]),
      })),
    );
    expect(failed).toContain("its tools carry permissions and risk inside the declared set");
  });
});
