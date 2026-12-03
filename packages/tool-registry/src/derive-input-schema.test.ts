import { describe, expect, it } from "vitest";
import { z } from "zod";
import { deriveInputSchema } from "./derive-input-schema.js";
import {
  MAX_INPUT_SCHEMA_BYTES,
  MAX_SCHEMA_DEPTH,
  MAX_SCHEMA_KEY_LENGTH,
  MAX_SCHEMA_STRING_LENGTH,
} from "./limits.js";
import { ToolRegistryError } from "./tool-errors.js";

function expectRejected(schema: z.ZodObject): void {
  let caught: unknown;
  try {
    deriveInputSchema(schema);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ToolRegistryError);
  expect((caught as ToolRegistryError).code).toBe("invalid_tool_definition");
}

describe("deriveInputSchema: snapshots", () => {
  it("derives a string property", () => {
    expect(deriveInputSchema(z.strictObject({ text: z.string() }))).toEqual({
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    });
  });

  it("derives number bounds", () => {
    const schema = deriveInputSchema(z.strictObject({ limit: z.number().min(1).max(50) }));

    expect(schema["properties"]).toEqual({ limit: { type: "number", minimum: 1, maximum: 50 } });
  });

  it("derives an enum", () => {
    const schema = deriveInputSchema(z.strictObject({ mode: z.enum(["fast", "deep"]) }));

    expect(schema["properties"]).toEqual({ mode: { type: "string", enum: ["fast", "deep"] } });
  });

  it("leaves an optional property out of `required`", () => {
    const schema = deriveInputSchema(
      z.strictObject({ timezone: z.string().optional(), text: z.string() }),
    );

    expect(schema["required"]).toEqual(["text"]);
  });

  it("derives nullable as a type list and keeps it required", () => {
    const schema = deriveInputSchema(z.strictObject({ note: z.string().nullable() }));

    expect(schema["properties"]).toEqual({ note: { type: ["string", "null"] } });
    expect(schema["required"]).toEqual(["note"]);
  });

  it("derives a default as `default` and makes the property optional (io: input)", () => {
    const schema = deriveInputSchema(z.strictObject({ limit: z.number().default(10) }));

    expect(schema["properties"]).toEqual({ limit: { default: 10, type: "number" } });
    expect(schema["required"]).toBeUndefined();
  });

  it("derives a nested strictObject with additionalProperties false at every level", () => {
    const schema = deriveInputSchema(
      z.strictObject({ filter: z.strictObject({ tag: z.string() }) }),
    );

    expect(schema["properties"]).toEqual({
      filter: {
        type: "object",
        properties: { tag: { type: "string" } },
        required: ["tag"],
        additionalProperties: false,
      },
    });
  });

  it("derives an array of strictObject", () => {
    const schema = deriveInputSchema(
      z.strictObject({ items: z.array(z.strictObject({ id: z.string() })).max(5) }),
    );

    expect(schema["properties"]).toEqual({
      items: {
        type: "array",
        items: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
        maxItems: 5,
      },
    });
  });

  it("derives .describe() on a property and on the root", () => {
    const schema = deriveInputSchema(
      z.strictObject({ text: z.string().describe("What to find") }).describe("Search input"),
    );

    expect(schema["description"]).toBe("Search input");
    expect(schema["properties"]).toEqual({ text: { type: "string", description: "What to find" } });
  });

  it("derives a union of primitives and a union of strict objects", () => {
    const schema = deriveInputSchema(
      z.strictObject({
        value: z.union([z.string(), z.number()]),
        shape: z.union([z.strictObject({ a: z.string() }), z.strictObject({ b: z.string() })]),
      }),
    );
    const properties = schema["properties"] as Record<string, Record<string, unknown>>;

    expect(properties["value"]).toEqual({ type: ["string", "number"] });
    expect(properties["shape"]?.["anyOf"]).toHaveLength(2);
  });

  it("derives an empty strictObject", () => {
    expect(deriveInputSchema(z.strictObject({}))).toEqual({
      type: "object",
      properties: {},
      additionalProperties: false,
    });
  });

  it("drops the $schema key", () => {
    expect("$schema" in deriveInputSchema(z.strictObject({ a: z.string() }))).toBe(false);
  });

  it("emits the pre-parse shape for transforms and pipes", () => {
    const schema = deriveInputSchema(
      z.strictObject({ size: z.string().transform((text) => text.length) }),
    );

    expect(schema["properties"]).toEqual({ size: { type: "string" } });
  });
});

describe("deriveInputSchema: result", () => {
  it("is plain JSON: a round trip gives an equal value", () => {
    const schema = deriveInputSchema(
      z.strictObject({
        a: z.string().min(1).max(9),
        b: z.array(z.strictObject({ c: z.enum(["x", "y"]).optional() })),
      }),
    );

    expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
  });

  it("is deep-frozen", () => {
    const schema = deriveInputSchema(z.strictObject({ a: z.strictObject({ b: z.string() }) }));

    expect(Object.isFrozen(schema)).toBe(true);
    expect(Object.isFrozen(schema["properties"])).toBe(true);
    expect(() => {
      (schema as Record<string, unknown>)["type"] = "array";
    }).toThrow(TypeError);
  });

  it("is a fresh value per call, so freezing never touches shared state", () => {
    const zodSchema = z.strictObject({ a: z.string() });

    expect(deriveInputSchema(zodSchema)).not.toBe(deriveInputSchema(zodSchema));
    expect(deriveInputSchema(zodSchema)).toEqual(deriveInputSchema(zodSchema));
  });

  it("inlines a reused schema instead of emitting $ref or $defs", () => {
    const address = z.strictObject({ street: z.string() });
    const schema = deriveInputSchema(z.strictObject({ home: address, work: address }));
    const text = JSON.stringify(schema);

    expect(text).not.toContain("$ref");
    expect(text).not.toContain("$defs");
    expect(text).not.toContain("definitions");
    const properties = schema["properties"] as Record<string, unknown>;
    expect(properties["home"]).toEqual(properties["work"]);
  });

  it("keeps a property that is literally named `type`, `$ref` or `properties`", () => {
    const schema = deriveInputSchema(
      z.strictObject({ type: z.string(), properties: z.string(), $ref: z.string() }),
    );

    expect(Object.keys(schema["properties"] as object).sort()).toEqual([
      "$ref",
      "properties",
      "type",
    ]);
  });
});

describe("deriveInputSchema: rejections", () => {
  it("rejects a plain z.object, which emits no additionalProperties", () => {
    expectRejected(z.object({ a: z.string() }));
  });

  it("rejects a nested plain z.object inside a strict root", () => {
    expectRejected(z.strictObject({ a: z.object({ b: z.string() }) }));
  });

  it("rejects a plain z.object inside an array or a union", () => {
    expectRejected(z.strictObject({ a: z.array(z.object({ b: z.string() })) }));
    expectRejected(z.strictObject({ a: z.union([z.object({ b: z.string() }), z.string()]) }));
  });

  it("rejects looseObject, passthrough and catchall", () => {
    expectRejected(z.looseObject({ a: z.string() }));
    expectRejected(z.strictObject({ a: z.object({ b: z.string() }).loose() }));
    expectRejected(z.object({ a: z.string() }).catchall(z.string()));
  });

  it("rejects a record, whose additionalProperties is a schema", () => {
    expectRejected(z.strictObject({ a: z.record(z.string(), z.string()) }));
  });

  it("rejects strip, which emits no additionalProperties", () => {
    expectRejected(z.object({ a: z.string() }).strip());
  });

  it.each([
    ["Date", () => z.strictObject({ at: z.date() })],
    ["Map", () => z.strictObject({ m: z.map(z.string(), z.string()) })],
    ["Set", () => z.strictObject({ s: z.set(z.string()) })],
    ["bigint", () => z.strictObject({ n: z.bigint() })],
    ["function", () => z.strictObject({ f: z.function() })],
    ["custom", () => z.strictObject({ c: z.custom<string>(() => true) })],
    ["undefined", () => z.strictObject({ u: z.undefined() })],
    ["NaN", () => z.strictObject({ n: z.nan() })],
  ])("rejects an unrepresentable type: %s", (_label, build) => {
    expectRejected(build());
  });

  it("rejects a cyclic schema", () => {
    const cyclic: z.ZodObject = z.strictObject({
      get child() {
        return cyclic.optional();
      },
    });

    expectRejected(cyclic);
  });

  it("rejects a schema that Zod represents with $ref (a shared meta id)", () => {
    const shared = z.strictObject({ x: z.string() }).meta({ id: "Shared" });

    expectRejected(z.strictObject({ a: shared, b: shared }));
  });

  it("rejects a schema nested deeper than the limit", () => {
    let nested: z.ZodObject = z.strictObject({ leaf: z.string() });
    for (let level = 0; level < MAX_SCHEMA_DEPTH; level += 1) {
      nested = z.strictObject({ child: nested });
    }

    expectRejected(nested);
  });

  it("accepts a schema just inside the depth limit", () => {
    let nested: z.ZodObject = z.strictObject({ leaf: z.string() });
    for (let level = 0; level < 3; level += 1) nested = z.strictObject({ child: nested });

    expect(deriveInputSchema(nested)["type"]).toBe("object");
  });

  it("rejects a schema over the byte limit", () => {
    const shape: Record<string, z.ZodString> = {};
    for (let index = 0; index < MAX_INPUT_SCHEMA_BYTES / 20; index += 1) {
      shape[`property_${String(index)}`] = z.string();
    }

    expectRejected(z.strictObject(shape));
  });

  it("never echoes Zod's message or schema content in the error", () => {
    const sentinel = "SECRET-schema-sentinel";
    let caught: unknown;
    try {
      deriveInputSchema(z.strictObject({ [sentinel]: z.date() }));
    } catch (error) {
      caught = error;
    }

    expect((caught as Error).message).toBe("The tool definition is invalid.");
    expect((caught as Error).message).not.toContain(sentinel);
    expect((caught as Error).message).not.toContain("Date");
  });

  it("turns a throwing getter in the schema into the fixed error", () => {
    const hostile = z.strictObject({
      get a(): z.ZodString {
        throw new Error("SECRET-getter");
      },
    });

    expectRejected(hostile);
  });
});

describe("deriveInputSchema: hostile content (H2, M1)", () => {
  it("rejects hidden characters in .describe(), .meta(), enum members and property names", () => {
    const hidden = "Find\u{202e}this\u{e0049}";

    expectRejected(z.strictObject({ a: z.string().describe(hidden) }));
    expectRejected(z.strictObject({ a: z.string() }).describe(hidden));
    expectRejected(z.strictObject({ a: z.string().meta({ title: hidden }) }));
    expectRejected(z.strictObject({ a: z.enum(["ok", hidden]) }));
    expectRejected(z.strictObject({ a: z.literal(hidden) }));
    expectRejected(z.strictObject({ a: z.string().default(hidden) }));
    expectRejected(z.strictObject({ [hidden]: z.string() }));
  });

  it("accepts the same positions with normal German and Cyrillic text", () => {
    const schema = deriveInputSchema(
      z.strictObject({
        grösse: z.string().describe("Größe der Bücher").default("Straße"),
        режим: z.enum(["швидко", "глибоко"]),
      }),
    );

    expect(JSON.stringify(schema)).toContain("Größe der Bücher");
  });

  it("rejects a description over the string limit and a key over the key limit", () => {
    expectRejected(
      z.strictObject({ a: z.string().describe("d".repeat(MAX_SCHEMA_STRING_LENGTH + 1)) }),
    );
    expectRejected(z.strictObject({ ["k".repeat(MAX_SCHEMA_KEY_LENGTH + 1)]: z.string() }));
    expect(
      deriveInputSchema(
        z.strictObject({ a: z.string().describe("d".repeat(MAX_SCHEMA_STRING_LENGTH)) }),
      ),
    ).toBeDefined();
  });

  it("copies a getter in .meta() once: the frozen result holds the value that was checked", () => {
    let reads = 0;
    const meta = {
      get title(): string {
        reads += 1;
        return reads === 1 ? "small" : "x".repeat(1_000_000);
      },
    };

    const schema = deriveInputSchema(z.strictObject({ a: z.string().meta(meta) }));
    const afterFirstRead = reads;
    JSON.stringify(schema);

    expect(reads).toBe(afterFirstRead);
    expect(JSON.stringify(schema).length).toBeLessThan(500);
  });

  it("checks what Zod emitted: a toJSON in .meta() cannot swap the value after the check", () => {
    // Zod's own structuredClone-style copy may call toJSON once, before this package sees any
    // value. What matters is that the walker checks and stores that same emitted copy, so a
    // toJSON that returns hidden text is caught, and one returning a big string hits the cap.
    const hidden = Object.assign([1], { toJSON: () => "x\u{e0049}y" });
    const big = Object.assign([1], { toJSON: () => "x".repeat(MAX_SCHEMA_STRING_LENGTH + 1) });
    const fine = Object.assign([1, 2], { toJSON: () => "ok" });

    expectRejected(z.strictObject({ a: z.string().meta({ examples: hidden }) }));
    expectRejected(z.strictObject({ a: z.string().meta({ examples: big }) }));
    const schema = deriveInputSchema(z.strictObject({ a: z.string().meta({ examples: fine }) }));
    expect(JSON.stringify(schema)).toContain('"examples":"ok"');
  });

  it("never emits an array hole: Zod turns it into null before the walker sees it", () => {
    // A huge sparse array in .meta() is NOT bounded here: Zod's own toJSONSchema walks it first
    // (seconds for 2**27 slots) and then throws. That cost sits inside Zod, before this package
    // sees any value, so it is a documented residual risk of trusting Zod meta, not tested.
    // eslint-disable-next-line no-sparse-arrays
    const withHole = [1, , 3];
    const schema = deriveInputSchema(
      z.strictObject({ a: z.string().meta({ examples: withHole }) }),
    );

    expect(JSON.stringify(schema)).toContain('"examples":[1,null,3]');
  });
});
