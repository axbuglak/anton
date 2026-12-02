import { userMessage } from "@anton/domain";
import type { ModelRequest, ModelStreamEvent } from "@anton/model-providers";
import { describe, expect, it } from "vitest";
import { buildDevScript, createScriptedFakeProvider } from "./scripted-fake-provider.js";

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
