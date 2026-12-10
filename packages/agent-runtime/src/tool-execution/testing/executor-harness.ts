import type { IdGenerator, JsonObject, JsonValue, Permission, ToolCall } from "@anton/domain";
import { createToolRegistry, validateToolMetadata } from "@anton/tool-registry";
import type {
  DefinedTool,
  ToolInputResult,
  ToolLogger,
  ToolRegistry,
  ValidatedInput,
} from "@anton/tool-registry";
import type { ApprovalGate } from "../approval-gate.js";
import type {
  PolicyGate,
  Scheduler,
  ToolCallScope,
  ToolExecutor,
  ToolExecutorDeps,
} from "../contracts.js";
import { createToolExecutor } from "../create-tool-executor.js";
import type { ToolExecutorOptions } from "../create-tool-executor.js";
import { createResultBudget } from "../result-budget.js";
import { createFakeToolExecutionRepository } from "./fake-tool-execution-repository.js";
import type { FakeToolExecutionRepository } from "./fake-tool-execution-repository.js";

export interface LoggedLine {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly fields: JsonObject;
  readonly message: string;
}

export interface RecordingLogger extends ToolLogger {
  readonly lines: LoggedLine[];
}

export function createRecordingLogger(): RecordingLogger {
  const lines: LoggedLine[] = [];
  const at =
    (level: LoggedLine["level"]) =>
    (fields: JsonObject, message: string): void => {
      lines.push({ level, fields, message });
    };
  return { lines, debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}

export const NEVER_FIRING_SCHEDULER: Scheduler = () => () => undefined;

export function createSequentialIds(): IdGenerator {
  let counter = 0;
  return {
    next(prefix) {
      counter += 1;
      return `${prefix}_${String(counter).padStart(4, "0")}`;
    },
  };
}

export const FIXED_NOW = new Date("2026-12-03T10:00:00.000Z");

export function createTickingClock(stepMs = 5): { now(): Date } {
  let ticks = 0;
  return {
    now() {
      ticks += 1;
      return new Date(FIXED_NOW.getTime() + ticks * stepMs);
    },
  };
}

export interface EchoToolSpec {
  readonly id?: string;
  readonly risk?: "low" | "medium" | "high";
  readonly permissions?: readonly Permission[];
  readonly enabled?: boolean;
  readonly result?: JsonValue;
  readonly onExecute?: (input: { text: string; count: number }) => void;
}

const ECHO_SCHEMA: JsonObject = {
  type: "object",
  properties: { text: { type: "string" }, count: { type: "integer" } },
  required: ["text"],
  additionalProperties: false,
};
const MAX_TEXT_LENGTH = 50;
const DEFAULT_COUNT = 1;

function parseEchoInput(raw: unknown): ToolInputResult {
  const record = raw as Record<string, unknown>;
  if (typeof record["text"] !== "string" || record["text"].length > MAX_TEXT_LENGTH) {
    return { ok: false, issues: [{ path: "text", message: "Expected a short string." }] };
  }
  const count = record["count"] ?? DEFAULT_COUNT;
  if (typeof count !== "number" || !Number.isInteger(count)) {
    return { ok: false, issues: [{ path: "count", message: "Expected an integer." }] };
  }
  const parsed: JsonObject = { text: record["text"], count };
  // Test-only mint of the brand: this stands in for what `defineTool` does.
  return { ok: true, value: parsed as unknown as ValidatedInput };
}

/**
 * A tool whose parser applies a default (`count`), so the parsed value differs from the raw one.
 * Built from `validateToolMetadata` because agent-runtime does not depend on zod.
 */
export function defineEchoTool(spec: EchoToolSpec = {}): DefinedTool {
  const metadata = validateToolMetadata({
    id: spec.id ?? "test.echo",
    description: "Echo test tool.",
    inputSchema: ECHO_SCHEMA,
    risk: spec.risk ?? "low",
    permissions: spec.permissions ?? [],
    timeoutMs: 1000,
    enabled: spec.enabled ?? true,
    source: "native",
  });
  return {
    metadata,
    implementation: {
      parseInput: parseEchoInput,
      execute: (input) => {
        const parsed = input as unknown as { text: string; count: number };
        spec.onExecute?.(parsed);
        return Promise.resolve(spec.result ?? { echoed: parsed.text });
      },
    },
  };
}

/** Test double: low risk runs, anything else is denied. The real engine is `@anton/policy`. */
export const LOW_RISK_ONLY_GATE: PolicyGate = {
  evaluate: ({ tool }) =>
    tool.risk === "low"
      ? { decision: "allow", reason: "low_risk_allowed" }
      : { decision: "deny", reason: "medium_risk_denied" },
};

export interface ExecutorHarness {
  readonly registry: ToolRegistry;
  readonly repository: FakeToolExecutionRepository;
  readonly logger: RecordingLogger;
  readonly executor: ToolExecutor;
  readonly deps: ToolExecutorDeps;
  scope(overrides?: Partial<ToolCallScope>): ToolCallScope;
}

export interface HarnessOptions {
  readonly tools?: readonly DefinedTool[];
  readonly policy?: PolicyGate;
  readonly maxResultChars?: number;
  readonly executorOptions?: ToolExecutorOptions;
  readonly scheduler?: Scheduler;
  /** The approval port. Absent: `require_approval` is a hard stop. */
  readonly approvals?: ApprovalGate;
}

export function createExecutorHarness(options: HarnessOptions = {}): ExecutorHarness {
  const registry = createToolRegistry();
  for (const tool of options.tools ?? [defineEchoTool()]) registry.register(tool);
  const repository = createFakeToolExecutionRepository();
  const logger = createRecordingLogger();
  const deps: ToolExecutorDeps = {
    catalog: registry,
    executions: repository,
    policy: options.policy ?? LOW_RISK_ONLY_GATE,
    clock: createTickingClock(),
    ids: createSequentialIds(),
    logger,
    scheduler: options.scheduler ?? NEVER_FIRING_SCHEDULER,
    ...(options.maxResultChars === undefined ? {} : { maxResultChars: options.maxResultChars }),
    ...(options.approvals === undefined ? {} : { approvals: options.approvals }),
  };
  const executor = createToolExecutor(deps, options.executorOptions);
  return {
    registry,
    repository,
    logger,
    executor,
    deps,
    scope(overrides = {}) {
      return {
        runId: "run_test",
        conversationId: "conv_test",
        callOrdinal: 1,
        signal: new AbortController().signal,
        offeredToolIds: new Set(registry.list().map((tool) => tool.id)),
        grantedPermissions: new Set<Permission>(),
        resultBudget: createResultBudget(),
        ...overrides,
      };
    },
  };
}

export function callOf(name: string, args: JsonObject = { text: "hi" }, id = "call_1"): ToolCall {
  return { id, name, arguments: args };
}
