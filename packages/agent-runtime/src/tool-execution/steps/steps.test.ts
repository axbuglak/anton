import type { AuditSink, NewAuditEvent, Permission } from "@anton/domain";
import { describe, expect, it, vi } from "vitest";
import type { ExecutionDraft, PolicyGate, Step, StepResult } from "../contracts.js";
import { runSteps } from "../run-steps.js";
import {
  callOf,
  createExecutorHarness,
  createRecordingLogger,
  defineEchoTool,
} from "../testing/executor-harness.js";
import { checkEnabled } from "./check-enabled.js";
import { checkPermissions } from "./check-permissions.js";
import { createEvaluatePolicyStep } from "./evaluate-policy.js";
import { parseArguments } from "./parse-arguments.js";
import { createResolveToolStep } from "./resolve-tool.js";

const SENTINEL = "SENTINEL-sk-test-123";

function draftFor(
  name: string,
  args: Record<string, string | number> = { text: "hi" },
  tools = [defineEchoTool()],
  offered?: readonly string[],
) {
  const harness = createExecutorHarness({ tools });
  const scope = harness.scope(offered === undefined ? {} : { offeredToolIds: new Set(offered) });
  const draft: ExecutionDraft = { call: callOf(name, args), scope };
  return { harness, draft };
}

async function resolved(args: Record<string, string | number> = { text: "hi" }) {
  const { harness, draft } = draftFor("test.echo", args);
  const result = (await createResolveToolStep(harness.registry)(draft)) as Extract<
    StepResult,
    { kind: "continue" }
  >;
  return { harness, draft: result.draft };
}

describe("resolveTool step", () => {
  it("continues with the metadata and implementation of an offered tool", async () => {
    const { harness, draft } = draftFor("test.echo");

    const result = await createResolveToolStep(harness.registry)(draft);

    expect(result.kind).toBe("continue");
    if (result.kind === "continue") {
      expect(result.draft.tool?.id).toBe("test.echo");
      expect(result.draft.implementation).toBeDefined();
    }
  });

  it("does not change the draft it received", async () => {
    const { harness, draft } = draftFor("test.echo");
    const before = { ...draft };

    await createResolveToolStep(harness.registry)(draft);

    expect(draft).toEqual(before);
    expect(draft.tool).toBeUndefined();
  });

  it("rejects a name that is not in the registry", () => {
    const { harness, draft } = draftFor(
      "nope.tool",
      { text: "hi" },
      [defineEchoTool()],
      ["nope.tool"],
    );

    expect(createResolveToolStep(harness.registry)(draft)).toEqual({
      kind: "reject",
      reason: "unknown_tool",
    });
  });

  it("rejects a registered tool that this turn did not offer", () => {
    const { harness, draft } = draftFor("test.echo", { text: "hi" }, [defineEchoTool()], []);

    expect(createResolveToolStep(harness.registry)(draft)).toEqual({
      kind: "reject",
      reason: "unknown_tool",
    });
  });

  it.each(["__proto__", "constructor", "toString", "hasOwnProperty"])(
    "rejects the object-property name %s",
    (name) => {
      const { harness, draft } = draftFor(name);

      expect(createResolveToolStep(harness.registry)(draft)).toEqual({
        kind: "reject",
        reason: "unknown_tool",
      });
    },
  );
});

describe("parseArguments step", () => {
  it("stores the parsed input and a hash over the parsed value", async () => {
    const { draft } = await resolved({ text: "hi" });

    const result = await parseArguments(draft);

    expect(result.kind).toBe("continue");
    if (result.kind === "continue") {
      expect(result.draft.input).toEqual({ text: "hi", count: 1 });
      expect(result.draft.argumentsHash).toMatch(/^[0-9a-f]{64}$/);
      expect(result.draft.validated).toBeDefined();
    }
  });

  it("hashes the parsed value, so the default applies to the hash", async () => {
    const withDefault = await parseArguments((await resolved({ text: "hi" })).draft);
    const explicit = await parseArguments((await resolved({ text: "hi", count: 1 })).draft);
    const other = await parseArguments((await resolved({ text: "hi", count: 2 })).draft);

    const hashes = [withDefault, explicit, other].map((r) =>
      r.kind === "continue" ? r.draft.argumentsHash : undefined,
    );
    expect(hashes[0]).toBe(hashes[1]);
    expect(hashes[0]).not.toBe(hashes[2]);
  });

  it("is the same for any key order", async () => {
    const left = await parseArguments((await resolved({ text: "hi", count: 3 })).draft);
    const right = await parseArguments((await resolved({ count: 3, text: "hi" })).draft);

    expect(left.kind === "continue" && right.kind === "continue").toBe(true);
    if (left.kind === "continue" && right.kind === "continue") {
      expect(left.draft.argumentsHash).toBe(right.draft.argumentsHash);
    }
  });

  it("rejects invalid arguments with the issues of the tool", async () => {
    const { draft } = await resolved({ text: 5 as unknown as string });

    const result = await parseArguments(draft);

    expect(result).toEqual({
      kind: "reject",
      reason: "invalid_arguments",
      issues: [{ path: "text", message: "Expected a short string." }],
    });
  });

  it("rejects arguments that are not an object", async () => {
    const { draft } = await resolved();
    const bad: ExecutionDraft = {
      ...draft,
      call: { id: "call_1", name: "test.echo", arguments: [1] as unknown as { a: 1 } },
    };

    const result = await parseArguments(bad);

    expect(result).toMatchObject({ kind: "reject", reason: "invalid_arguments" });
  });

  it("rejects when the parser throws, without echoing the error", async () => {
    const { draft } = await resolved();
    const throwing = {
      ...draft,
      implementation: {
        parseInput: () => {
          throw new Error(SENTINEL);
        },
        execute: () => Promise.resolve(null),
      },
    };

    const result = await parseArguments(throwing);

    expect(result).toEqual({ kind: "reject", reason: "invalid_arguments" });
  });

  it("rejects when the parsed value cannot be canonicalised", async () => {
    const { draft } = await resolved();
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    const implementation = {
      parseInput: () => ({ ok: true as const, value: cyclic as never }),
      execute: () => Promise.resolve(null),
    };

    const result = await parseArguments({ ...draft, implementation });

    expect(result).toEqual({ kind: "reject", reason: "invalid_arguments" });
  });

  it("does not change the draft it received", async () => {
    const { draft } = await resolved();

    await parseArguments(draft);

    expect(draft.input).toBeUndefined();
    expect(draft.argumentsHash).toBeUndefined();
  });
});

describe("checkEnabled step", () => {
  it("continues for an enabled tool", async () => {
    const { draft } = await resolved();

    expect(await checkEnabled(draft)).toEqual({ kind: "continue", draft });
  });

  it("rejects a disabled tool", () => {
    const harness = createExecutorHarness({ tools: [defineEchoTool({ enabled: false })] });
    const tool = harness.registry.get("test.echo");

    const result = checkEnabled({
      call: callOf("test.echo"),
      scope: harness.scope(),
      ...(tool === undefined ? {} : { tool }),
    });

    expect(result).toEqual({ kind: "reject", reason: "disabled" });
  });
});

describe("checkPermissions step", () => {
  const needsFiles = async (granted: readonly Permission[]) => {
    const harness = createExecutorHarness({
      tools: [defineEchoTool({ permissions: ["files.read", "memory.read"] })],
    });
    const tool = harness.registry.get("test.echo");
    return await checkPermissions({
      call: callOf("test.echo"),
      scope: harness.scope({ grantedPermissions: new Set(granted) }),
      ...(tool === undefined ? {} : { tool }),
    });
  };

  it("continues when every required permission is granted", async () => {
    const result = await needsFiles(["files.read", "memory.read", "files.write"]);

    expect(result.kind).toBe("continue");
  });

  it.each([[[]], [["files.read"]], [["memory.read"]], [["files.write"]]] as const)(
    "rejects when only %j is granted",
    async (granted) => {
      expect(await needsFiles(granted)).toEqual({ kind: "reject", reason: "permission_denied" });
    },
  );

  it("continues for a tool that needs nothing and a run that grants nothing", async () => {
    const { draft } = await resolved();

    expect((await checkPermissions(draft)).kind).toBe("continue");
  });
});

const FAIL_CLOSED = { decision: "deny", reason: "policy_error" } as const;

describe("evaluatePolicy step", () => {
  async function parsedDraft() {
    const { draft } = await resolved();
    const parsed = await parseArguments(draft);
    if (parsed.kind !== "continue") throw new Error("setup failed");
    return parsed.draft;
  }

  it("passes the tool, parsed input, hash and run IDs to the gate", async () => {
    const evaluate = vi
      .fn<PolicyGate["evaluate"]>()
      .mockReturnValue({ decision: "allow", reason: "low_risk_allowed" });
    const draft = await parsedDraft();

    const result = await createEvaluatePolicyStep({
      policy: { evaluate },
      logger: createRecordingLogger(),
    })(draft);

    expect(result.kind).toBe("continue");
    expect(evaluate).toHaveBeenCalledWith({
      tool: draft.tool,
      input: { text: "hi", count: 1 },
      argumentsHash: draft.argumentsHash,
      runId: "run_test",
      conversationId: "conv_test",
    });
  });

  it("rejects a denial as policy_denied", async () => {
    const policy: PolicyGate = {
      evaluate: () => Promise.resolve({ decision: "deny", reason: "medium_risk_denied" }),
    };

    const result = await createEvaluatePolicyStep({ policy, logger: createRecordingLogger() })(
      await parsedDraft(),
    );

    expect(result).toMatchObject({ kind: "reject", reason: "policy_denied" });
  });

  it("denies and logs the class name only when the gate throws", async () => {
    const logger = createRecordingLogger();
    const policy: PolicyGate = {
      evaluate: () => {
        throw new TypeError(SENTINEL);
      },
    };

    const result = await createEvaluatePolicyStep({ policy, logger })(await parsedDraft());

    expect(result).toMatchObject({ kind: "reject", reason: "policy_denied" });
    expect(logger.lines).toHaveLength(1);
    expect(logger.lines[0]?.fields).toMatchObject({ errorClass: "TypeError", toolId: "test.echo" });
    expect(JSON.stringify(logger.lines)).not.toContain(SENTINEL);
  });

  it("logs a sanitized class, never a hostile error name", async () => {
    const logger = createRecordingLogger();
    const hostile = new Error("x");
    hostile.name = "SECRET-NOTE-BODY sk-123";
    const policy: PolicyGate = {
      evaluate: () => {
        throw hostile;
      },
    };

    const result = await createEvaluatePolicyStep({ policy, logger })(await parsedDraft());

    expect(result).toEqual({ kind: "reject", reason: "policy_denied", policy: FAIL_CLOSED });
    expect(logger.lines[0]?.fields).toMatchObject({ errorClass: "Error" });
    expect(JSON.stringify(logger.lines)).not.toContain("SECRET-NOTE-BODY");
  });

  describe("a gate that returns something that is not a decision", () => {
    const JUNK_MARKER = "SECRET-DECISION-CONTENT";
    const junkCases: readonly [string, () => unknown][] = [
      ["undefined", () => undefined],
      ["null", () => null],
      ["a string", () => JUNK_MARKER],
      ["an empty object", () => ({})],
      [
        "an unknown decision",
        () => ({ decision: "maybe", reason: "low_risk_allowed", note: JUNK_MARKER }),
      ],
      ["a known decision without a reason", () => ({ decision: "allow" })],
      [
        "a known decision with an unknown reason",
        () => ({ decision: "allow", reason: JUNK_MARKER }),
      ],
      ["a number as decision", () => ({ decision: 1 })],
      ["an array", () => [{ decision: "allow", reason: "low_risk_allowed" }]],
      [
        "a throwing decision getter",
        () => ({
          get decision(): string {
            throw new Error(JUNK_MARKER);
          },
        }),
      ],
      ["a promise of undefined", () => Promise.resolve(undefined)],
      ["a promise of junk", () => Promise.resolve({ decision: JUNK_MARKER })],
      ["a promise that rejects", () => Promise.reject(new Error(JUNK_MARKER))],
      [
        "a thenable that resolves junk",
        () => ({
          then: (resolve: (value: unknown) => void) => {
            resolve({ decision: JUNK_MARKER });
          },
        }),
      ],
      [
        "a thenable that throws",
        () => ({
          then: () => {
            throw new Error(JUNK_MARKER);
          },
        }),
      ],
    ];

    it.each(junkCases)("denies as policy_denied for %s", async (_name, produce) => {
      const logger = createRecordingLogger();
      const policy = { evaluate: () => produce() } as unknown as PolicyGate;

      const result = await createEvaluatePolicyStep({ policy, logger })(await parsedDraft());

      expect(result).toMatchObject({ kind: "reject", reason: "policy_denied" });
      expect(JSON.stringify(logger.lines)).not.toContain(JUNK_MARKER);
    });

    it("allows a decision with an extra field", async () => {
      const policy = {
        evaluate: () => ({ decision: "allow", reason: "low_risk_allowed", extra: 1 }),
      } as unknown as PolicyGate;

      const result = await createEvaluatePolicyStep({ policy, logger: createRecordingLogger() })(
        await parsedDraft(),
      );

      expect(result.kind).toBe("continue");
    });
  });

  it("gives the gate a frozen copy, so it cannot change the input that runs", async () => {
    const draft = await parsedDraft();
    let seen: Record<string, unknown> | undefined;
    const policy: PolicyGate = {
      evaluate: (query) => {
        seen = query.input;
        return { decision: "allow", reason: "low_risk_allowed" };
      },
    };

    const result = await createEvaluatePolicyStep({ policy, logger: createRecordingLogger() })(
      draft,
    );

    expect(result.kind).toBe("continue");
    expect(seen).toEqual(draft.input);
    expect(seen).not.toBe(draft.input);
    expect(Object.isFrozen(seen)).toBe(true);
    expect(() => {
      (seen as Record<string, unknown>)["text"] = "changed";
    }).toThrow(TypeError);
    expect(draft.input).toEqual({ text: "hi", count: 1 });
  });
});

describe("runSteps", () => {
  const passing: Step = (draft) => ({ kind: "continue", draft });

  it("runs async and sync steps in order and returns the final draft", async () => {
    const order: string[] = [];
    const first: Step = (draft) => {
      order.push("first");
      return { kind: "continue", draft: { ...draft, argumentsHash: "one" } };
    };
    const second: Step = async (draft) => {
      await Promise.resolve();
      order.push("second");
      return {
        kind: "continue",
        draft: { ...draft, argumentsHash: `${draft.argumentsHash ?? ""}-two` },
      };
    };
    const { draft } = draftFor("test.echo");

    const result = await runSteps([first, second], draft);

    expect(order).toEqual(["first", "second"]);
    expect(result.kind === "continue" && result.draft.argumentsHash).toBe("one-two");
    expect(draft.argumentsHash).toBeUndefined();
  });

  it("stops at the first rejection and skips later steps", async () => {
    const later = vi.fn(passing);
    const rejecting: Step = () => ({ kind: "reject", reason: "disabled" });
    const { draft } = draftFor("test.echo");

    const result = await runSteps([passing, rejecting, later], draft);

    expect(result).toMatchObject({ kind: "reject", reason: "disabled" });
    expect(later).not.toHaveBeenCalled();
  });

  it("returns the draft the rejecting step saw, with the issues", async () => {
    const issues = [{ path: "a", message: "bad" }];
    const mark: Step = (draft) => ({ kind: "continue", draft: { ...draft, argumentsHash: "h" } });
    const rejecting: Step = () => ({ kind: "reject", reason: "invalid_arguments", issues });
    const { draft } = draftFor("test.echo");

    const result = await runSteps([mark, rejecting], draft);

    expect(result).toMatchObject({ kind: "reject", issues });
    expect(result.kind === "reject" && result.draft.argumentsHash).toBe("h");
  });

  it("continues with no steps", async () => {
    const { draft } = draftFor("test.echo");

    expect(await runSteps([], draft)).toEqual({ kind: "continue", draft });
  });
});

describe("evaluatePolicy step audit of policy_error", () => {
  async function parsedDraft() {
    const { draft } = await resolved();
    const parsed = await parseArguments(draft);
    if (parsed.kind !== "continue") throw new Error("setup failed");
    return parsed.draft;
  }

  function sink() {
    const telemetry: NewAuditEvent[] = [];
    const recorded: NewAuditEvent[] = [];
    const audit: AuditSink = {
      record: (event) => void recorded.push(event),
      recordTelemetry: (event) => void telemetry.push(event),
    };
    return { audit, telemetry, recorded };
  }

  it("audits a throwing gate as deny / policy_error", async () => {
    const { audit, telemetry } = sink();
    const policy: PolicyGate = {
      evaluate: () => {
        throw new Error("boom");
      },
    };
    const result = await createEvaluatePolicyStep({
      policy,
      logger: createRecordingLogger(),
      audit,
    })(await parsedDraft());
    expect(result).toMatchObject({ kind: "reject", reason: "policy_denied" });
    expect(telemetry).toHaveLength(1);
    expect(telemetry[0]).toMatchObject({
      type: "policy.decision",
      metadata: { decision: "deny", reason: "policy_error" },
    });
  });

  it("audits a junk outcome as deny / policy_error", async () => {
    const { audit, telemetry } = sink();
    const policy = { evaluate: () => ({ decision: "maybe" }) } as unknown as PolicyGate;
    await createEvaluatePolicyStep({ policy, logger: createRecordingLogger(), audit })(
      await parsedDraft(),
    );
    expect(telemetry[0]?.metadata).toMatchObject({ decision: "deny", reason: "policy_error" });
  });

  it("still denies when the sink itself fails on an allow", async () => {
    const policy: PolicyGate = {
      evaluate: () => ({ decision: "allow", reason: "low_risk_allowed" }),
    };
    const audit: AuditSink = {
      record: () => {
        throw new Error("down");
      },
      recordTelemetry: () => undefined,
    };
    const result = await createEvaluatePolicyStep({
      policy,
      logger: createRecordingLogger(),
      audit,
    })(await parsedDraft());
    expect(result).toMatchObject({ kind: "reject", reason: "policy_denied" });
  });
});
