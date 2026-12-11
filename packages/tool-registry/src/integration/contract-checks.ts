import { RISK_LEVELS, SIDE_EFFECT_PERMISSIONS } from "@anton/domain";
import type { ToolRegistry } from "../tool-catalog.js";
import { IntegrationConfigError } from "./config-error.js";
import { INTEGRATION_ERROR_CODES, INTEGRATION_HEALTH_STATUSES } from "./integration.js";
import type { Integration, IntegrationHealthReport } from "./integration.js";

/**
 * The suite every integration runs (P7-06, spec 8.8, ADR-0056). Plain named cases with no test
 * runner import, like `toolContractChecks`; `runIntegrationContractTests` binds them to vitest.
 * An integration cannot opt out of a case: the mocked-API harness is REQUIRED, so an integration
 * without a test double for its external API fails the suite instead of skipping the case.
 */

/** One integration under test, built over a fake external API. */
export interface IntegrationFixture {
  readonly integration: Integration;
  /** The registry the integration's tools live in (a fresh one per fixture). */
  readonly registry: ToolRegistry;
  /** Handles the integration holds right now: watchers, timers, connections, in-flight calls. */
  openResources(): number;
  /** Waits until asynchronous registration (a dynamic MCP tool list) has settled. */
  settle?(): Promise<void>;
  /** Releases anything the fixture itself created (temp dirs, databases). */
  dispose(): Promise<void>;
}

export interface IntegrationContractHarness {
  /** Builds a fresh, STOPPED integration over valid config and the mock API. */
  create(): Promise<IntegrationFixture>;
  /** Builds with this config and throws on a bad one. Used for the config-validation cases. */
  createWithConfig(config: unknown): Promise<IntegrationFixture>;
  /** Configs the schema must reject. `canary` is a value in it that must never be echoed. */
  readonly invalidConfigs: readonly { readonly config: unknown; readonly canary: string }[];
  /** Strings that must never appear in health, errors or tool metadata (keys, tokens, paths). */
  readonly secrets: readonly string[];
  /**
   * The mocked-API test: drives the integration against its fake external API and checks the
   * integration behaves (a search returns the canned hit, a call reaches the fake connection).
   * Required.
   */
  readonly mockedApi: {
    readonly description: string;
    run(fixture: IntegrationFixture): Promise<void>;
  };
}

export interface IntegrationContractCheck {
  readonly name: string;
  run(): Promise<void>;
}

export interface TestRunner {
  describe(name: string, body: () => void): void;
  it(name: string, body: () => Promise<void> | void): void;
}

function fail(message: string): never {
  throw new Error(`Integration contract violated: ${message}`);
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) fail(message);
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function checkHealthShape(report: IntegrationHealthReport, secrets: readonly string[]): void {
  assert(
    (INTEGRATION_HEALTH_STATUSES as readonly string[]).includes(report.status),
    "health status is outside the closed set",
  );
  assert(
    report.errorCode === null ||
      (INTEGRATION_ERROR_CODES as readonly string[]).includes(report.errorCode),
    "health error code is outside the closed set",
  );
  assert(
    report.status !== "ok" || report.errorCode === null,
    "an ok health report carries an error code",
  );
  assert(ISO_UTC.test(report.checkedAt), "checkedAt is not a UTC ISO timestamp");
  assert(
    new Date(report.checkedAt).toISOString() === report.checkedAt,
    "checkedAt is not a valid timestamp",
  );
  const text = JSON.stringify(report);
  for (const secret of secrets) assert(!text.includes(secret), "health contains a secret");
  const allowed = new Set(["status", "errorCode", "checkedAt", "detail"]);
  for (const key of Object.keys(report)) assert(allowed.has(key), "health has an unknown field");
  if (report.detail !== null) {
    const detailKeys = new Set(["state", "circuit", "inFlightCalls", "failedAttempts"]);
    for (const key of Object.keys(report.detail)) {
      assert(detailKeys.has(key), "health detail has an unknown field");
    }
  }
}

async function withFixture(
  harness: IntegrationContractHarness,
  body: (fixture: IntegrationFixture) => Promise<void>,
): Promise<void> {
  const fixture = await harness.create();
  try {
    await body(fixture);
  } finally {
    await fixture.integration.stop();
    await fixture.dispose();
  }
}

async function started(fixture: IntegrationFixture): Promise<void> {
  fixture.integration.tools.register(fixture.registry);
  await fixture.integration.start();
  await fixture.settle?.();
}

export function integrationContractChecks(
  harness: IntegrationContractHarness,
): readonly IntegrationContractCheck[] {
  return [
    {
      name: "has a valid id, a display name and declared permissions",
      run: () =>
        withFixture(harness, (fixture) => {
          const { integration } = fixture;
          assert(/^[a-z][a-z0-9_.-]{0,63}$/.test(integration.id), "id is not a valid slug");
          assert(integration.displayName.trim().length > 0, "display name is empty");
          const sorted = [...integration.permissions].sort();
          assert(
            JSON.stringify(sorted) === JSON.stringify(integration.permissions),
            "permissions are not sorted",
          );
          return Promise.resolve();
        }),
    },
    {
      name: "rejects bad config without echoing any value",
      run: async () => {
        assert(harness.invalidConfigs.length > 0, "the harness gives no invalid config");
        for (const { config, canary } of harness.invalidConfigs) {
          let caught: unknown;
          try {
            const fixture = await harness.createWithConfig(config);
            await fixture.dispose();
          } catch (error) {
            caught = error;
          }
          assert(caught instanceof IntegrationConfigError, "bad config was not rejected");
          const dump = JSON.stringify(caught, Object.getOwnPropertyNames(caught));
          assert(!dump.includes(canary), "a config value was echoed in the error");
          assert(!String(caught).includes(canary), "a config value was echoed in the message");
          for (const secret of harness.secrets) {
            assert(!dump.includes(secret), "a secret appeared in the config error");
          }
        }
      },
    },
    {
      name: "reports health in the closed shape, before start and while running",
      run: () =>
        withFixture(harness, async (fixture) => {
          checkHealthShape(fixture.integration.health(), harness.secrets);
          await started(fixture);
          checkHealthShape(fixture.integration.health(), harness.secrets);
          checkHealthShape(await fixture.integration.healthCheck(), harness.secrets);
          await fixture.integration.stop();
          checkHealthShape(fixture.integration.health(), harness.secrets);
        }),
    },
    {
      name: "start and stop twice are safe and keep the state consistent",
      run: () =>
        withFixture(harness, async (fixture) => {
          const { integration } = fixture;
          // Read through a function: a property compared twice would be narrowed by TypeScript.
          const stateNow = (): string => integration.state;
          assert(stateNow() === "stopped", "a new integration is not stopped");
          await integration.stop();
          assert(stateNow() === "stopped", "stop on a stopped integration changed state");
          await started(fixture);
          await integration.start();
          assert(stateNow() === "running", "start twice did not leave it running");
          await Promise.all([integration.stop(), integration.stop()]);
          assert(stateNow() === "stopped", "stop twice did not leave it stopped");
        }),
    },
    {
      name: "disable and re-enable is idempotent and restores the same tools",
      run: () =>
        withFixture(harness, async (fixture) => {
          const { integration } = fixture;
          await started(fixture);
          const before = [...integration.tools.ids()].sort();
          for (let round = 0; round < 3; round += 1) {
            await integration.stop();
            await integration.start();
            await fixture.settle?.();
          }
          assert((integration.state as string) === "running", "re-enable did not restart it");
          const after = [...integration.tools.ids()].sort();
          assert(
            JSON.stringify(before) === JSON.stringify(after),
            "the tool set changed across disable and re-enable",
          );
          for (const id of after) {
            assert(fixture.registry.get(id) !== undefined, "a tool is missing after re-enable");
          }
        }),
    },
    {
      name: "stop releases every resource and a restart reopens them",
      run: () =>
        withFixture(harness, async (fixture) => {
          const baseline = fixture.openResources();
          await started(fixture);
          const whileRunning = fixture.openResources();
          assert(whileRunning >= baseline, "running holds fewer resources than stopped");
          await fixture.integration.stop();
          assert(fixture.openResources() === baseline, "stop leaked a watcher, timer or handle");
          await fixture.integration.start();
          await fixture.settle?.();
          assert(fixture.openResources() === whileRunning, "restart did not reopen the same set");
          await fixture.integration.stop();
          assert(fixture.openResources() === baseline, "second stop leaked a handle");
        }),
    },
    {
      name: "its tools carry permissions and risk inside the declared set",
      run: () =>
        withFixture(harness, async (fixture) => {
          const { integration, registry } = fixture;
          await started(fixture);
          const declared = new Set<string>(integration.permissions);
          for (const id of integration.tools.ids()) {
            const tool = registry.get(id);
            assert(tool !== undefined, "a tool the integration owns is not in the registry");
            assert((RISK_LEVELS as readonly string[]).includes(tool.risk), "a tool has no risk");
            for (const permission of tool.permissions) {
              assert(declared.has(permission), "a tool needs a permission the integration omits");
            }
            const sideEffect = tool.permissions.some((permission) =>
              (SIDE_EFFECT_PERMISSIONS as readonly string[]).includes(permission),
            );
            assert(!sideEffect || tool.risk !== "low", "a side-effect tool is declared low risk");
            const text = JSON.stringify(tool);
            for (const secret of harness.secrets) {
              assert(!text.includes(secret), "tool metadata contains a secret");
            }
          }
        }),
    },
    {
      name: "registering its tools twice does not throw or duplicate",
      run: () =>
        withFixture(harness, (fixture) => {
          fixture.integration.tools.register(fixture.registry);
          const first = fixture.registry.list().length;
          fixture.integration.tools.register(fixture.registry);
          assert(fixture.registry.list().length === first, "a second register added tools");
          // The ids it claims are all in the registry after registering: nothing is half-registered.
          for (const id of fixture.integration.tools.ids()) {
            assert(fixture.registry.get(id) !== undefined, "a claimed tool id is not registered");
          }
          return Promise.resolve();
        }),
    },
    {
      name: "keeps no secret in health or errors after the fake API fails",
      run: () =>
        withFixture(harness, async (fixture) => {
          await started(fixture);
          await harness.mockedApi.run(fixture);
          const after = await fixture.integration.healthCheck();
          checkHealthShape(after, harness.secrets);
          await fixture.integration.stop();
          checkHealthShape(fixture.integration.health(), harness.secrets);
        }),
    },
    {
      name: "runs its mocked-API test",
      run: () => {
        assert(harness.mockedApi.description.trim().length > 0, "the mocked-API test is unnamed");
        return withFixture(harness, async (fixture) => {
          await started(fixture);
          await harness.mockedApi.run(fixture);
        });
      },
    },
  ];
}

/** Binds the checks to a runner: `runIntegrationContractTests("obsidian", harness, { describe, it })`. */
export function runIntegrationContractTests(
  name: string,
  harness: IntegrationContractHarness,
  runner: TestRunner,
): void {
  runner.describe(`Integration contract: ${name}`, () => {
    for (const check of integrationContractChecks(harness)) {
      runner.it(check.name, () => check.run());
    }
  });
}
