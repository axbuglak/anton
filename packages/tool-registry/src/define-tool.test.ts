import type { JsonValue } from "@anton/domain";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ToolOutputError, defineTool } from "./define-tool.js";
import * as deriveModule from "./derive-input-schema.js";
import { MAX_TOOL_RESULT_CHARS } from "./limits.js";
import { createToolRegistry } from "./tool-registry.js";
import { ToolRegistryError } from "./tool-errors.js";
import { createToolContext, type ToolContext } from "./tool-context.js";
import type { DefinedTool, ValidatedInput } from "./tool-implementation.js";

const SECRET = "SECRET-sk-live-4242";

function makeContext(): ToolContext {
  return createToolContext({
    runId: "run_1",
    conversationId: "conv_1",
    signal: new AbortController().signal,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    clock: { now: () => new Date(0) },
  });
}

function parsedValue(tool: DefinedTool, raw: unknown): ValidatedInput {
  const result = tool.implementation.parseInput(raw);
  if (!result.ok) throw new Error("expected valid input");
  return result.value;
}

function baseSpec() {
  return {
    id: "notes.search",
    description: "Search notes.",
    input: z.strictObject({ text: z.string().min(1), limit: z.number().int().max(50).default(10) }),
    risk: "low" as const,
    permissions: ["memory.read" as const],
    timeoutMs: 2000,
  };
}

describe("defineTool: metadata", () => {
  it("builds native, enabled-by-default metadata with the derived schema", () => {
    const tool = defineTool({ ...baseSpec(), execute: () => Promise.resolve({ ok: true }) });

    expect(tool.metadata).toMatchObject({
      id: "notes.search",
      name: "notes.search",
      source: "native",
      enabled: true,
      version: "1.0.0",
      risk: "low",
      permissions: ["memory.read"],
      timeoutMs: 2000,
      keywords: [],
    });
    expect(tool.metadata.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["text"],
    });
  });

  it("passes optional fields through and normalizes them", () => {
    const tool = defineTool({
      ...baseSpec(),
      name: "Search notes",
      enabled: false,
      version: "2.1.0",
      category: "notes",
      keywords: ["Vault", "notes"],
      permissions: ["memory.read", "files.read", "memory.read"],
      execute: () => Promise.resolve(null),
    });

    expect(tool.metadata).toMatchObject({
      name: "Search notes",
      enabled: false,
      version: "2.1.0",
      category: "notes",
      keywords: ["notes", "vault"],
      permissions: ["files.read", "memory.read"],
    });
  });

  it("derives the input schema exactly once", () => {
    const spy = vi.spyOn(deriveModule, "deriveInputSchema");

    defineTool({ ...baseSpec(), execute: () => Promise.resolve(null) });

    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("deep-freezes the tool, its metadata and its implementation", () => {
    const tool = defineTool({ ...baseSpec(), execute: () => Promise.resolve(null) });

    expect(Object.isFrozen(tool)).toBe(true);
    expect(Object.isFrozen(tool.metadata)).toBe(true);
    expect(Object.isFrozen(tool.metadata.inputSchema)).toBe(true);
    expect(Object.isFrozen(tool.implementation)).toBe(true);
    expect(() => {
      (tool.metadata as { enabled: boolean }).enabled = false;
    }).toThrow(TypeError);
    expect(() => {
      (tool.implementation as { execute: unknown }).execute = () => null;
    }).toThrow(TypeError);
  });

  it.each([
    ["system.execute", { permissions: ["system.execute" as never] }],
    ["bad id", { id: "Bad__Id" }],
    ["zero timeout", { timeoutMs: 0 }],
    ["empty description", { description: "" }],
  ])("rejects %s with invalid_tool_definition", (_label, override) => {
    expect(() =>
      defineTool({ ...baseSpec(), ...override, execute: () => Promise.resolve(null) }),
    ).toThrow(ToolRegistryError);
  });

  it("rejects a non-strict input schema and an unrepresentable one", () => {
    expect(() =>
      defineTool({
        ...baseSpec(),
        input: z.object({ a: z.string() }),
        execute: () => Promise.resolve(null),
      }),
    ).toThrow(ToolRegistryError);
    expect(() =>
      defineTool({
        ...baseSpec(),
        input: z.strictObject({ at: z.date() }),
        execute: () => Promise.resolve(null),
      }),
    ).toThrow(ToolRegistryError);
  });

  it("rejects a spec without an execute function", () => {
    expect(() => defineTool({ ...baseSpec() } as never)).toThrow(ToolRegistryError);
  });

  it("throws only the fixed error for a hostile spec getter", () => {
    const spec = {
      ...baseSpec(),
      execute: () => Promise.resolve(null),
      get description(): string {
        throw new Error(SECRET);
      },
    };

    let caught: unknown;
    try {
      defineTool(spec);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ToolRegistryError);
    expect((caught as Error).message).not.toContain(SECRET);
  });
});

describe("defineTool: parseInput", () => {
  const execute = vi.fn(() => Promise.resolve({ ok: true }));
  const tool = defineTool({ ...baseSpec(), execute });

  it("returns ok with the parsed value, defaults applied", () => {
    const result = tool.implementation.parseInput({ text: "hello" });

    expect(result).toEqual({ ok: true, value: { text: "hello", limit: 10 } });
  });

  it("rejects extra model-supplied keys", () => {
    const result = tool.implementation.parseInput({ text: "hello", admin: true });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toEqual([{ path: "", message: "Unexpected property." }]);
  });

  it("rejects non-object input of every kind", () => {
    for (const raw of [null, undefined, "text", 5, [], true]) {
      expect(tool.implementation.parseInput(raw).ok).toBe(false);
    }
  });

  it("reports dotted paths with array indexes", () => {
    const nested = defineTool({
      ...baseSpec(),
      input: z.strictObject({
        a: z.strictObject({ b: z.array(z.strictObject({ c: z.number() })) }),
      }),
      execute: () => Promise.resolve(null),
    });

    const result = nested.implementation.parseInput({ a: { b: [{ c: 1 }, { c: "x" }] } });

    expect(result).toEqual({
      ok: false,
      issues: [{ path: "a.b.1.c", message: "Expected number." }],
    });
  });

  it("never puts the rejected value in an issue", () => {
    const strict = defineTool({
      ...baseSpec(),
      input: z.strictObject({
        mode: z.enum(["fast", "deep"]),
        kind: z.literal("note"),
        email: z.email(),
        code: z.string().regex(/^\d+$/),
        name: z.string().min(40),
        tags: z.array(z.string()).max(1),
        pick: z.union([z.string().min(99), z.number()]),
        custom: z.string().refine(() => false, `refinement says ${SECRET}`),
      }),
      execute: () => Promise.resolve(null),
    });

    const result = strict.implementation.parseInput({
      mode: SECRET,
      kind: SECRET,
      email: SECRET,
      code: SECRET,
      name: SECRET,
      tags: [SECRET, SECRET],
      pick: SECRET,
      custom: SECRET,
      [SECRET]: SECRET,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.length).toBeGreaterThan(5);
    expect(JSON.stringify(result.issues)).not.toContain(SECRET);
  });

  it("replaces a path segment that is not a short plain identifier with a placeholder", () => {
    const odd = defineTool({
      ...baseSpec(),
      input: z.strictObject({ "needs quoting!": z.number(), [SECRET.repeat(5)]: z.number() }),
      execute: () => Promise.resolve(null),
    });

    const result = odd.implementation.parseInput({
      "needs quoting!": "x",
      [SECRET.repeat(5)]: "y",
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((issue) => issue.path)).toEqual(["?", "?"]);
  });

  it("caps the number of issues and the message length", () => {
    const wide = defineTool({
      ...baseSpec(),
      input: z.strictObject(
        Object.fromEntries(Array.from({ length: 30 }, (_u, i) => [`f${String(i)}`, z.string()])),
      ),
      execute: () => Promise.resolve(null),
    });

    const result = wide.implementation.parseInput({});

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toHaveLength(10);
    expect(result.issues.every((issue) => issue.message.length <= 200)).toBe(true);
  });

  it("turns a throwing refinement into one fixed issue", () => {
    const throwing = defineTool({
      ...baseSpec(),
      input: z.strictObject({
        a: z.string().refine(() => {
          throw new Error(SECRET);
        }),
      }),
      execute: () => Promise.resolve(null),
    });

    const result = throwing.implementation.parseInput({ a: SECRET });

    expect(result).toEqual({
      ok: false,
      issues: [{ path: "", message: "The input could not be checked." }],
    });
  });

  it("never calls execute: parsing alone has no side effect", () => {
    execute.mockClear();

    tool.implementation.parseInput({ text: "" });
    tool.implementation.parseInput({ text: "ok" });

    expect(execute).not.toHaveBeenCalled();
  });

  it("does not mutate or retain the raw input", () => {
    const raw = { text: "hello" };

    const result = tool.implementation.parseInput(raw);

    expect(raw).toEqual({ text: "hello" });
    expect(result.ok && result.value === (raw as unknown)).toBe(false);
  });
});

describe("defineTool: execute", () => {
  it("passes the parsed (defaulted and transformed) value to the tool body", async () => {
    const seen: unknown[] = [];
    const tool = defineTool({
      ...baseSpec(),
      input: z.strictObject({
        text: z.string().transform((text) => text.trim().toUpperCase()),
        limit: z.number().default(7),
      }),
      execute: (input) => {
        seen.push(input);
        return Promise.resolve({ text: input.text });
      },
    });

    const result = await tool.implementation.execute(
      parsedValue(tool, { text: "  hi " }),
      makeContext(),
    );

    expect(seen).toEqual([{ text: "HI", limit: 7 }]);
    expect(result).toEqual({ text: "HI" });
  });

  it("hands the context through unchanged", async () => {
    const context = makeContext();
    let received: ToolContext | undefined;
    const tool = defineTool({
      ...baseSpec(),
      execute: (_input, ctx) => {
        received = ctx;
        return Promise.resolve(null);
      },
    });

    await tool.implementation.execute(parsedValue(tool, { text: "x" }), context);

    expect(received).toBe(context);
  });

  it("never runs execute when the input is invalid", () => {
    const execute = vi.fn(() => Promise.resolve(null));
    const tool = defineTool({ ...baseSpec(), execute });

    const result = tool.implementation.parseInput({ text: 123 });

    expect(result.ok).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it("refuses an input that parseInput of this tool did not produce", async () => {
    const execute = vi.fn(() => Promise.resolve(null));
    const tool = defineTool({ ...baseSpec(), execute });
    const other = defineTool({ ...baseSpec(), id: "notes.other", execute });
    const forged = { text: "x" } as unknown as ValidatedInput;

    await expect(tool.implementation.execute(forged, makeContext())).rejects.toBeInstanceOf(
      ToolRegistryError,
    );
    await expect(
      tool.implementation.execute(parsedValue(other, { text: "x" }), makeContext()),
    ).rejects.toBeInstanceOf(ToolRegistryError);
    expect(execute).not.toHaveBeenCalled();
  });

  it("returns a deep-frozen clone of the result", async () => {
    const raw = { items: [{ id: 1 }] };
    const tool = defineTool({ ...baseSpec(), execute: () => Promise.resolve(raw) });

    const result = (await tool.implementation.execute(
      parsedValue(tool, { text: "x" }),
      makeContext(),
    )) as typeof raw;

    expect(result).toEqual(raw);
    expect(result).not.toBe(raw);
    expect(Object.isFrozen(raw)).toBe(false);
    expect(Object.isFrozen(result.items[0])).toBe(true);
    expect(() => result.items.push({ id: 2 })).toThrow(TypeError);
  });

  it("propagates an error thrown by the tool body unchanged", async () => {
    const failure = new Error("boom");
    const tool = defineTool({ ...baseSpec(), execute: () => Promise.reject(failure) });

    await expect(
      tool.implementation.execute(parsedValue(tool, { text: "x" }), makeContext()),
    ).rejects.toBe(failure);
  });
});

describe("defineTool: output", () => {
  const output = z.strictObject({ count: z.number() });

  it("strips unknown output fields when an output schema is given", async () => {
    const withLeak = { count: 1, leak: SECRET };
    const tool = defineTool({
      ...baseSpec(),
      output: z.object({ count: z.number() }),
      execute: () => Promise.resolve(withLeak),
    });

    const result = await tool.implementation.execute(
      parsedValue(tool, { text: "x" }),
      makeContext(),
    );

    expect(result).toEqual({ count: 1 });
  });

  it("throws ToolOutputError with a fixed message on a schema mismatch", async () => {
    const tool = defineTool({
      ...baseSpec(),
      output,
      execute: () => Promise.resolve({ count: SECRET } as unknown as { count: number }),
    });

    const failure = await tool.implementation
      .execute(parsedValue(tool, { text: "x" }), makeContext())
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ToolOutputError);
    expect((failure as ToolOutputError).reason).toBe("output_schema_mismatch");
    expect((failure as Error).message).not.toContain(SECRET);
  });

  it.each([
    ["undefined", undefined],
    ["a function", () => 1],
    ["NaN", Number.NaN],
    ["Infinity", Infinity],
    ["a bigint", 10n],
    ["a Date", new Date(0)],
    ["a Map", new Map()],
    [
      "a class instance",
      new (class Secret {
        readonly value = SECRET;
      })(),
    ],
    ["a symbol", Symbol(SECRET)],
    [
      "a nested undefined-free cycle",
      (() => {
        const c: Record<string, unknown> = {};
        c["self"] = c;
        return c;
      })(),
    ],
  ])("rejects a non-JSON result: %s", async (_label, value) => {
    const tool = defineTool({
      ...baseSpec(),
      execute: () => Promise.resolve(value as unknown as JsonValue),
    });

    const failure = await tool.implementation
      .execute(parsedValue(tool, { text: "x" }), makeContext())
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ToolOutputError);
    expect((failure as ToolOutputError).reason).toBe("output_not_json");
    expect((failure as Error).message).not.toContain(SECRET);
  });

  it("accepts every JSON value kind", async () => {
    for (const value of [null, true, 0, "s", [], [1, "a", null], { a: { b: [1] } }]) {
      const tool = defineTool({
        ...baseSpec(),
        execute: () => Promise.resolve(value as JsonValue),
      });

      await expect(
        tool.implementation.execute(parsedValue(tool, { text: "x" }), makeContext()),
      ).resolves.toEqual(value);
    }
  });
});

const QUICK_MS = 1000;

async function executeToFailure(tool: DefinedTool): Promise<unknown> {
  return tool.implementation
    .execute(parsedValue(tool, { text: "x" }), makeContext())
    .catch((error: unknown) => error);
}

describe("defineTool: schema text safety (H2)", () => {
  it("rejects bidi and tag characters in .describe() on a property and on the root", () => {
    for (const hidden of ["Find\u{202e}this", "Find\u{e0049}this", "Find\u{200b}this"]) {
      expect(() =>
        defineTool({
          ...baseSpec(),
          input: z.strictObject({ text: z.string().describe(hidden) }),
          execute: () => Promise.resolve(null),
        }),
      ).toThrow(ToolRegistryError);
      expect(() =>
        defineTool({
          ...baseSpec(),
          input: z.strictObject({ text: z.string() }).describe(hidden),
          execute: () => Promise.resolve(null),
        }),
      ).toThrow(ToolRegistryError);
    }
  });

  it("rejects a property name or enum member with a hidden character", () => {
    expect(() =>
      defineTool({
        ...baseSpec(),
        input: z.strictObject({ ["na\u{202e}me"]: z.string() }),
        execute: () => Promise.resolve(null),
      }),
    ).toThrow(ToolRegistryError);
    expect(() =>
      defineTool({
        ...baseSpec(),
        input: z.strictObject({ mode: z.enum(["fast", "de\u{e0049}ep"]) }),
        execute: () => Promise.resolve(null),
      }),
    ).toThrow(ToolRegistryError);
  });

  it("rejects a 2000-character .describe()", () => {
    expect(() =>
      defineTool({
        ...baseSpec(),
        input: z.strictObject({ text: z.string().describe("d".repeat(2000)) }),
        execute: () => Promise.resolve(null),
      }),
    ).toThrow(ToolRegistryError);
  });
});

describe("defineTool: parsed value is frozen and detached (M2, L3)", () => {
  it("throws in strict mode when the parsed value is mutated", () => {
    const tool = defineTool({ ...baseSpec(), execute: () => Promise.resolve(null) });
    const value = parsedValue(tool, { text: "hello" }) as unknown as {
      text: string;
      limit: number;
    };

    expect(Object.isFrozen(value)).toBe(true);
    expect(() => {
      value.text = "changed";
    }).toThrow(TypeError);
  });

  it("freezes nested parsed values too", () => {
    const tool = defineTool({
      ...baseSpec(),
      input: z.strictObject({ filter: z.strictObject({ tags: z.array(z.string()) }) }),
      execute: () => Promise.resolve(null),
    });
    const value = parsedValue(tool, { filter: { tags: ["a"] } }) as unknown as {
      filter: { tags: string[] };
    };

    expect(() => value.filter.tags.push("b")).toThrow(TypeError);
  });

  it("allows executing the same parsed value twice and shows both runs identical data", async () => {
    const seen: unknown[] = [];
    const tool = defineTool({
      ...baseSpec(),
      execute: (input) => {
        seen.push(JSON.stringify(input));
        return Promise.resolve(null);
      },
    });
    const value = parsedValue(tool, { text: "hello" });

    await tool.implementation.execute(value, makeContext());
    await tool.implementation.execute(value, makeContext());

    expect(seen).toEqual(['{"text":"hello","limit":10}', '{"text":"hello","limit":10}']);
  });

  it("does not freeze or share an object default of the schema", () => {
    const shared = { depth: 1 };
    const tool = defineTool({
      ...baseSpec(),
      input: z.strictObject({
        options: z.strictObject({ depth: z.number() }).default(() => shared),
      }),
      execute: () => Promise.resolve(null),
    });

    const value = parsedValue(tool, {}) as unknown as { options: { depth: number } };

    expect(value.options).toEqual({ depth: 1 });
    expect(value.options).not.toBe(shared);
    expect(Object.isFrozen(shared)).toBe(false);
    shared.depth = 2;
    expect(value.options.depth).toBe(1);
  });

  it("does not freeze the caller's raw input", () => {
    const tool = defineTool({ ...baseSpec(), execute: () => Promise.resolve(null) });
    const raw = { text: "hello" };

    parsedValue(tool, raw);

    expect(Object.isFrozen(raw)).toBe(false);
  });

  it("returns the fixed issue when a transform produces a primitive", () => {
    const tool = defineTool({
      ...baseSpec(),
      input: z.strictObject({ text: z.string() }).overwrite(() => 5 as never),
      execute: () => Promise.resolve(null),
    });

    expect(tool.implementation.parseInput({ text: "x" })).toEqual({
      ok: false,
      issues: [{ path: "", message: "The input could not be checked." }],
    });
  });

  it("returns the fixed issue for null and array results, and for non-JSON parsed output", () => {
    for (const produced of [null, [1], () => 1, new Date(0)]) {
      const tool = defineTool({
        ...baseSpec(),
        input: z.strictObject({ text: z.string() }).overwrite(() => produced as never),
        execute: () => Promise.resolve(null),
      });

      expect(tool.implementation.parseInput({ text: "x" }).ok).toBe(false);
    }
  });

  it("gives execute the parsed OUTPUT (after defaults and coercion), not the raw input", async () => {
    const seen: unknown[] = [];
    const tool = defineTool({
      ...baseSpec(),
      input: z.strictObject({ count: z.coerce.number(), mode: z.string().default("fast") }),
      execute: (input) => {
        seen.push(input);
        return Promise.resolve(null);
      },
    });

    await tool.implementation.execute(
      (tool.implementation.parseInput({ count: "3" }) as { value: ValidatedInput }).value,
      makeContext(),
    );

    expect(seen).toEqual([{ count: 3, mode: "fast" }]);
  });
});

describe("defineTool: the spec is read once (M3)", () => {
  it("keeps running the original execute and input schema after the spec is mutated", async () => {
    const original = vi.fn(() => Promise.resolve({ from: "original" }));
    const replacement = vi.fn(() => Promise.resolve({ from: "replacement" }));
    const spec = { ...baseSpec(), execute: original } as {
      input: z.ZodObject;
      execute: () => Promise<JsonValue>;
    } & ReturnType<typeof baseSpec>;
    const tool = defineTool(spec as never);

    spec.execute = replacement;
    spec.input = z.strictObject({ other: z.string() }) as never;
    (spec as { output?: unknown }).output = z.strictObject({ never: z.string() });
    const parsed = tool.implementation.parseInput({ text: "hello" });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    await expect(tool.implementation.execute(parsed.value, makeContext())).resolves.toEqual({
      from: "original",
    });
    expect(replacement).not.toHaveBeenCalled();
    expect(tool.implementation.parseInput({ other: "x" }).ok).toBe(false);
  });

  it("keeps the registered implementation after the caller mutates a hand-built object", async () => {
    const calls: string[] = [];
    const handBuilt = {
      parseInput: (raw: unknown) => ({ ok: true as const, value: raw as ValidatedInput }),
      execute: () => {
        calls.push("original");
        return Promise.resolve(null);
      },
    };
    const tool = defineTool({ ...baseSpec(), execute: () => Promise.resolve(null) });
    const registry = createToolRegistry();
    registry.register({ metadata: tool.metadata, implementation: handBuilt });

    handBuilt.execute = () => {
      calls.push("replacement");
      return Promise.resolve(null);
    };
    handBuilt.parseInput = () => ({ ok: false as never, issues: [] }) as never;
    const resolved = registry.resolve("notes.search");
    const input = resolved?.implementation.parseInput({ a: 1 });
    await resolved?.implementation.execute(
      (input as { value: ValidatedInput }).value,
      makeContext(),
    );

    expect(calls).toEqual(["original"]);
    expect(input?.ok).toBe(true);
  });
});

describe("defineTool: output is cloned once and bounded (M1)", () => {
  it("reads a getter once, so a result cannot grow after the check", async () => {
    let reads = 0;
    const tool = defineTool({
      ...baseSpec(),
      execute: () =>
        Promise.resolve({
          get value(): string {
            reads += 1;
            return reads === 1 ? "small" : "x".repeat(MAX_TOOL_RESULT_CHARS * 2);
          },
        }),
    });

    const result = await tool.implementation.execute(
      parsedValue(tool, { text: "x" }),
      makeContext(),
    );

    expect(result).toEqual({ value: "small" });
    expect(reads).toBe(1);
  });

  it("never calls toJSON, even when it would return deep nesting or a 5 MB string", async () => {
    let calls = 0;
    const deep: unknown[] = [];
    let cursor = deep;
    for (let level = 0; level < 200; level += 1) {
      const next: unknown[] = [];
      cursor.push(next);
      cursor = next;
    }
    const withDeep = Object.assign([1], {
      toJSON() {
        calls += 1;
        return deep;
      },
    });
    const withBigString = Object.assign([2], {
      toJSON() {
        calls += 1;
        return "x".repeat(5_000_000);
      },
    });
    const tool = defineTool({
      ...baseSpec(),
      execute: () => Promise.resolve([withDeep, withBigString] as unknown as JsonValue),
    });

    const result = await tool.implementation.execute(
      parsedValue(tool, { text: "x" }),
      makeContext(),
    );

    expect(calls).toBe(0);
    expect(result).toEqual([[1], [2]]);
  });

  it("rejects a huge sparse array quickly", async () => {
    const tool = defineTool({
      ...baseSpec(),
      execute: () => Promise.resolve(new Array<unknown>(2 ** 27) as unknown as JsonValue),
    });
    const started = performance.now();

    const failure = await executeToFailure(tool);

    expect(failure).toBeInstanceOf(ToolOutputError);
    expect(performance.now() - started).toBeLessThan(QUICK_MS);
  });

  it("rejects an array with a hole as not JSON", async () => {
    const tool = defineTool({
      ...baseSpec(),
      // eslint-disable-next-line no-sparse-arrays
      execute: () => Promise.resolve([1, , 3] as unknown as JsonValue),
    });

    expect(((await executeToFailure(tool)) as ToolOutputError).reason).toBe("output_not_json");
  });

  it("caps the serialized size: exactly the limit passes, one more is output_too_large", async () => {
    const exact = "x".repeat(MAX_TOOL_RESULT_CHARS - 2);
    const over = "x".repeat(MAX_TOOL_RESULT_CHARS - 1);
    const fits = defineTool({ ...baseSpec(), execute: () => Promise.resolve(exact) });
    const tooBig = defineTool({ ...baseSpec(), execute: () => Promise.resolve(over) });

    await expect(
      fits.implementation.execute(parsedValue(fits, { text: "x" }), makeContext()),
    ).resolves.toBe(exact);
    const failure = await executeToFailure(tooBig);

    expect(failure).toBeInstanceOf(ToolOutputError);
    expect((failure as ToolOutputError).reason).toBe("output_too_large");
    expect((failure as Error).message).not.toContain("xxxx");
  });

  it("caps a 5 MB string and a result made of many medium strings", async () => {
    const big = defineTool({
      ...baseSpec(),
      execute: () => Promise.resolve("x".repeat(5_000_000)),
    });
    const many = defineTool({
      ...baseSpec(),
      execute: () => Promise.resolve(Array.from({ length: 50 }, () => "y".repeat(50_000))),
    });

    expect(((await executeToFailure(big)) as ToolOutputError).reason).toBe("output_too_large");
    expect(((await executeToFailure(many)) as ToolOutputError).reason).toBe("output_too_large");
  });

  it("validates the clone against the output schema, not the original", async () => {
    let reads = 0;
    const tool = defineTool({
      ...baseSpec(),
      output: z.strictObject({ count: z.number() }),
      execute: () =>
        Promise.resolve({
          get count(): number | string {
            reads += 1;
            return reads === 1 ? 1 : "not a number";
          },
        } as unknown as { count: number }),
    });

    const result = await tool.implementation.execute(
      parsedValue(tool, { text: "x" }),
      makeContext(),
    );

    expect(result).toEqual({ count: 1 });
  });
});
