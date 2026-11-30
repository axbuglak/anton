import { describe, expect, it } from "vitest";
import { solidColorPng, solidRedPngBase64 } from "./sample-image.mjs";
import { STYLES, TOOL_PROMPT, argumentsAsObject } from "./styles.mjs";

const [openAi, anthropic] = STYLES;
const MODEL = "model-under-test";

describe("request shapes", () => {
  it("builds an OpenAI-style tool request with function tools", () => {
    const request = openAi.tool(MODEL, TOOL_PROMPT);

    expect(request.tools[0]).toMatchObject({
      type: "function",
      function: { name: "get_current_time" },
    });
    expect(request.tools[0].function.parameters.required).toEqual(["city"]);
  });

  it("builds an Anthropic-style tool request with input_schema and a token limit", () => {
    const request = anthropic.tool(MODEL, TOOL_PROMPT);

    expect(request.tools[0]).toMatchObject({ name: "get_current_time" });
    expect(request.tools[0].input_schema.required).toEqual(["city"]);
    expect(request.max_tokens).toBeGreaterThan(0);
  });

  it("uses a response schema for OpenAI-style structured output and a forced tool for Anthropic", () => {
    expect(openAi.structured(MODEL).response_format.type).toBe("json_schema");
    expect(anthropic.structured(MODEL).tool_choice).toEqual({
      type: "tool",
      name: "record_capital",
    });
  });

  it("sends the image in each family's own shape", () => {
    const image = solidRedPngBase64();

    expect(openAi.image(MODEL, image).messages[0].content[1].image_url.url).toBe(
      `data:image/png;base64,${image}`,
    );
    expect(anthropic.image(MODEL, image).messages[0].content[0].source).toMatchObject({
      type: "base64",
      media_type: "image/png",
    });
  });

  it("sends the key as a bearer token for both families", () => {
    for (const style of STYLES) {
      expect(style.headers("k").authorization).toBe("Bearer k");
    }
  });
});

describe("response parsing", () => {
  it("reads an OpenAI-style tool call with string arguments", () => {
    const parsed = openAi.parse({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_1",
                function: { name: "get_current_time", arguments: '{"city":"Berlin"}' },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    });

    expect(parsed.toolCalls).toHaveLength(1);
    expect(argumentsAsObject(parsed.toolCalls[0])).toEqual({ city: "Berlin" });
    expect(parsed.finishReason).toBe("tool_calls");
    expect(parsed.usageKeys).toEqual(["prompt_tokens", "completion_tokens"]);
  });

  it("reads an Anthropic-style tool_use block with object input", () => {
    const parsed = anthropic.parse({
      stop_reason: "tool_use",
      content: [
        { type: "text", text: "Checking." },
        { type: "tool_use", id: "toolu_1", name: "get_current_time", input: { city: "Berlin" } },
      ],
      usage: { input_tokens: 5, output_tokens: 2 },
    });

    expect(parsed.text).toBe("Checking.");
    expect(argumentsAsObject(parsed.toolCalls[0])).toEqual({ city: "Berlin" });
  });

  it("survives a body that is not the expected shape", () => {
    for (const style of STYLES) {
      expect(style.parse(undefined)).toMatchObject({ text: "", toolCalls: [] });
      expect(style.parse({ unexpected: true }).toolCalls).toEqual([]);
    }
  });

  it("reports unparseable tool arguments as undefined instead of throwing", () => {
    expect(argumentsAsObject({ arguments: "{broken" })).toBeUndefined();
  });
});

describe("tool result turns", () => {
  const calls = [{ id: "c1" }, { id: "c2" }];

  it("sends one tool message per call for the OpenAI-style family", () => {
    expect(openAi.toolResultTurns(calls, "r")).toEqual([
      { role: "tool", tool_call_id: "c1", content: "r" },
      { role: "tool", tool_call_id: "c2", content: "r" },
    ]);
  });

  it("sends one user turn with a result block per call for the Anthropic-style family", () => {
    const [turn] = anthropic.toolResultTurns(calls, "r");

    expect(turn.role).toBe("user");
    expect(turn.content.map((block) => block.tool_use_id)).toEqual(["c1", "c2"]);
  });
});

describe("solidColorPng", () => {
  const png = solidColorPng({ size: 4, red: 1, green: 2, blue: 3 });

  it("writes the PNG signature, the requested size and a closing chunk", () => {
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.readUInt32BE(16)).toBe(4);
    expect(png.readUInt32BE(20)).toBe(4);
    expect(png.subarray(-8, -4).toString("ascii")).toBe("IEND");
  });

  it("produces a base64 string for the probe", () => {
    expect(Buffer.from(solidRedPngBase64(), "base64").subarray(1, 4).toString("ascii")).toBe("PNG");
  });
});
