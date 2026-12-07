import { RISK_LEVELS } from "@anton/domain";
import type { JsonValue } from "@anton/domain";
import { MAX_TIMEOUT_MS, MAX_TOOL_RESULT_CHARS } from "./limits.js";
import { ToolRegistryError } from "./tool-errors.js";
import { createToolContext } from "./tool-context.js";
import type { ToolContext } from "./tool-context.js";
import type { DefinedTool, ValidatedInput } from "./tool-implementation.js";

/**
 * Reusable contract checks for any tool (spec 18.1). It returns plain named cases and imports no
 * test runner, so each tool test file decides how to run them:
 *
 *   for (const check of toolContractChecks(tool, spec)) it(check.name, () => check.run());
 *
 * The checks cover input validation, risk and permission metadata, the timeout bound, error
 * normalization and output serialization. Tool-specific behaviour stays in the tool's own test.
 */
export interface ToolContractSpec {
  /** Arguments the tool accepts. Its output must be plain JSON within the size cap. */
  readonly validInput: unknown;
  /** Arguments the tool must reject, and the issues must not echo any string taken from them. */
  readonly invalidInputs: readonly unknown[];
  /** Overrides on top of a default context (a fixed clock, for example). */
  readonly context?: Partial<ToolContext>;
}

export interface ToolContractCheck {
  readonly name: string;
  run(): Promise<void>;
}

const NOOP = (): void => undefined;
// A hanging tool fails the check after this long at most, not after its full declared timeout.
const MAX_TIMEOUT_CHECK_MS = 1_000;

function fail(message: string): never {
  throw new Error(`Tool contract violated: ${message}`);
}

function buildContext(overrides: Partial<ToolContext> | undefined): ToolContext {
  return createToolContext({
    runId: "run_contract",
    conversationId: "conv_contract",
    signal: new AbortController().signal,
    logger: { debug: NOOP, info: NOOP, warn: NOOP, error: NOOP },
    clock: { now: () => new Date(0) },
    ...overrides,
  });
}

/** Every string value and every object key of the rejected input. */
function textsIn(value: unknown, found: string[] = []): string[] {
  if (typeof value === "string") found.push(value);
  else if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      found.push(key);
      textsIn(child, found);
    }
  }
  return found;
}

function checkMetadata(tool: DefinedTool): void {
  const { metadata } = tool;
  if (!RISK_LEVELS.includes(metadata.risk)) fail("risk is not declared");
  if (!Array.isArray(metadata.permissions)) fail("permissions are not declared");
  if (metadata.description.trim().length === 0) fail("description is empty");
  if (!Number.isInteger(metadata.timeoutMs) || metadata.timeoutMs <= 0) fail("timeout is not set");
  if (metadata.timeoutMs > MAX_TIMEOUT_MS) fail("timeout exceeds the maximum");
  if (metadata.inputSchema["type"] !== "object") fail("input schema is not an object schema");
}

function checkInvalidInput(tool: DefinedTool, invalid: unknown): void {
  const result = tool.implementation.parseInput(invalid);
  if (result.ok) fail("invalid input was accepted");
  // Messages only: `path` is the schema's own property name, which may equal a key sent in.
  const issueText = result.issues.map((issue) => issue.message).join("\n");
  for (const text of textsIn(invalid)) {
    if (text.length > 0 && issueText.includes(text)) {
      fail("an input issue repeats the rejected value");
    }
  }
}

async function checkExecution(
  tool: DefinedTool,
  spec: ToolContractSpec,
  signal?: AbortSignal,
): Promise<JsonValue> {
  const parsed = tool.implementation.parseInput(spec.validInput);
  if (!parsed.ok) fail("valid input was rejected");
  const output = await tool.implementation.execute(
    parsed.value,
    buildContext({ ...spec.context, ...(signal === undefined ? {} : { signal }) }),
  );
  const text = JSON.stringify(output);
  if (JSON.stringify(JSON.parse(text)) !== text) fail("output does not survive a JSON round trip");
  if (text.length > MAX_TOOL_RESULT_CHARS) fail("output exceeds the result cap");
  return output;
}

export function toolContractChecks(
  tool: DefinedTool,
  spec: ToolContractSpec,
): readonly ToolContractCheck[] {
  return [
    {
      name: "declares risk, permissions, description and a bounded timeout",
      run: () => {
        checkMetadata(tool);
        return Promise.resolve();
      },
    },
    {
      name: "rejects invalid input without echoing it",
      run: () => {
        if (spec.invalidInputs.length === 0) fail("no invalid input was given");
        for (const invalid of spec.invalidInputs) checkInvalidInput(tool, invalid);
        return Promise.resolve();
      },
    },
    {
      name: "never runs with input that did not come from parseInput",
      run: async () => {
        const forged = Object.freeze({}) as unknown as ValidatedInput;
        const outcome = await tool.implementation
          .execute(forged, buildContext(spec.context))
          .then(() => "ran" as const)
          .catch((error: unknown) =>
            error instanceof ToolRegistryError && error.code === "invalid_tool_definition"
              ? ("rejected" as const)
              : ("other" as const),
          );
        if (outcome !== "rejected") fail("execute did not refuse unvalidated input");
      },
    },
    {
      name: "returns plain JSON within the size cap",
      run: async () => {
        await checkExecution(tool, spec);
      },
    },
    {
      name: "finishes within its declared timeout",
      run: async () => {
        const abort = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<"timeout">((resolve) => {
          timer = setTimeout(
            () => {
              abort.abort();
              resolve("timeout");
            },
            Math.min(tool.metadata.timeoutMs, MAX_TIMEOUT_CHECK_MS),
          );
        });
        const outcome = await Promise.race([
          checkExecution(tool, spec, abort.signal).then(() => "done" as const),
          timeout,
        ]);
        clearTimeout(timer);
        if (outcome === "timeout") fail("execute outlasted its declared timeout");
      },
    },
  ];
}
