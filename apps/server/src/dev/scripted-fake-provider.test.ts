import { assistantMessage, toolResultMessage, userMessage } from "@anton/domain";
import type { ModelRequest, ModelStreamEvent } from "@anton/model-providers";
import { describe, expect, it } from "vitest";
import { SYSTEM_ECHO_TOOL_ID } from "../tools/system-echo.js";
import {
  AFTER_TOOL_ANSWER,
  buildDevScript,
  createScriptedFakeProvider,
} from "./scripted-fake-provider.js";

const REQUEST: ModelRequest = { messages: [userMessage("hi")] };
const FAST_SCRIPT = buildDevScript(1);

async function collect(events: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const collected: ModelStreamEvent[] = [];
  for await (const event of events) {
    collected.push(event);
  }
  return collected;
}

describe("createScriptedFakeProvider", () => {
  it("answers every request with the same multi-chunk script", async () => {
    const provider = createScriptedFakeProvider(FAST_SCRIPT);

    const first = await collect(provider.stream(REQUEST));
    const second = await collect(provider.stream(REQUEST));

    expect(first).toEqual(second);
    expect(first.filter((event) => event.type === "text-delta").length).toBeGreaterThan(1);
    expect(first.at(-1)).toEqual({ type: "done", finishReason: "stop" });
  });

  it("ends with a cancelled error when the signal aborts mid-stream", async () => {
    const provider = createScriptedFakeProvider(buildDevScript(50));
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, 20);

    const events = await collect(provider.stream(REQUEST, { signal: controller.signal }));

    expect(events.at(-1)?.type).toBe("error");
  });

  it("supports non-streaming generate", async () => {
    const response = await createScriptedFakeProvider(FAST_SCRIPT).generate(REQUEST);

    expect(response.finishReason).toBe("stop");
  });
});

describe("createScriptedFakeProvider tool scripts", () => {
  const ECHO_TOOL = {
    name: SYSTEM_ECHO_TOOL_ID,
    description: "Returns the text.",
    inputSchema: { type: "object" },
  };

  function withTools(...messages: ModelRequest["messages"]): ModelRequest {
    return { messages, tools: [ECHO_TOOL] };
  }

  const provider = createScriptedFakeProvider(FAST_SCRIPT);

  it("asks for one system.echo call after /echo", async () => {
    const events = await collect(provider.stream(withTools(userMessage("/echo hello there"))));

    expect(events.filter((event) => event.type === "tool-call-complete")).toEqual([
      {
        type: "tool-call-complete",
        toolCall: {
          id: expect.stringMatching(/^dev_call_/) as string,
          name: SYSTEM_ECHO_TOOL_ID,
          arguments: { text: "hello there" },
        },
      },
    ]);
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "tool_calls" });
  });

  it("answers with fixed text after a tool result and quotes nothing from it", async () => {
    const call = { id: "dev_call_9", name: SYSTEM_ECHO_TOOL_ID, arguments: { text: "secret" } };
    const events = await collect(
      provider.stream(
        withTools(
          userMessage("/echo secret"),
          assistantMessage("", [call]),
          toolResultMessage("dev_call_9", "secret-result"),
        ),
      ),
    );

    const text = events.flatMap((event) => (event.type === "text-delta" ? [event.text] : []));
    expect(text.join("")).toBe(AFTER_TOOL_ANSWER);
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "stop" });
  });

  it("asks for another system.echo call in every round of /loop, with a fresh call id", async () => {
    const call = { id: "dev_call_1", name: SYSTEM_ECHO_TOOL_ID, arguments: { text: "loop" } };
    const first = await collect(provider.stream(withTools(userMessage("/loop"))));
    const second = await collect(
      provider.stream(
        withTools(
          userMessage("/loop"),
          assistantMessage("", [call]),
          toolResultMessage("dev_call_1", "{}"),
        ),
      ),
    );

    const ids = [first, second].flatMap((events) =>
      events.flatMap((event) => (event.type === "tool-call-complete" ? [event.toolCall.id] : [])),
    );
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(second.at(-1)).toEqual({ type: "done", finishReason: "tool_calls" });
  });

  it("keeps the plain answer for an ordinary message, with or without the tool", async () => {
    const plain = await collect(provider.stream(withTools(userMessage("hello"))));
    const withoutTools = await collect(provider.stream({ messages: [userMessage("/echo hi")] }));

    expect(plain.some((event) => event.type === "tool-call-complete")).toBe(false);
    expect(withoutTools.some((event) => event.type === "tool-call-complete")).toBe(false);
    expect(plain.at(-1)).toEqual({ type: "done", finishReason: "stop" });
  });
});
