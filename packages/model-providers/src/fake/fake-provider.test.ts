import { toolResultMessage, userMessage } from "@anton/domain";
import { describe, expect, it } from "vitest";
import {
  CancelledError,
  MalformedResponseError,
  TimeoutError,
  UnsupportedCapabilityError,
} from "../contracts/index.js";
import type { ModelStreamEvent } from "../contracts/index.js";
import { FakeProvider } from "./fake-provider.js";

const request = { messages: [userMessage("hi")] };

async function collect(events: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const collected: ModelStreamEvent[] = [];
  for await (const event of events) {
    collected.push(event);
  }
  return collected;
}

describe("FakeProvider", () => {
  it("plays queued scripts in order, one per request", async () => {
    const provider = new FakeProvider()
      .enqueue([
        { type: "text-delta", text: "one" },
        { type: "done", finishReason: "stop" },
      ])
      .enqueue([
        { type: "text-delta", text: "two" },
        { type: "done", finishReason: "stop" },
      ]);

    const first = await provider.generate(request);
    const second = await provider.generate(request);

    expect(first.message.content).toEqual([{ type: "text", text: "one" }]);
    expect(second.message.content).toEqual([{ type: "text", text: "two" }]);
  });

  it("records every request it receives", async () => {
    const provider = new FakeProvider().enqueue([{ type: "done", finishReason: "stop" }]);
    const followUp = { messages: [userMessage("a"), toolResultMessage("call_1", "result")] };

    await provider.generate(followUp);

    expect(provider.requests).toEqual([followUp]);
  });

  it("builds a response from the same events a stream emits", async () => {
    const script = [
      { type: "text-delta", text: "a" },
      { type: "text-delta", text: "b" },
      { type: "usage", usage: { inputTokens: 3, outputTokens: 2 } },
      { type: "done", finishReason: "stop" },
    ] as const;

    const streamed = await collect(new FakeProvider().enqueue(script).stream(request));
    const generated = await new FakeProvider().enqueue(script).generate(request);

    expect(streamed).toEqual(script);
    expect(generated.message.content).toEqual([{ type: "text", text: "ab" }]);
    expect(generated.usage).toEqual({ inputTokens: 3, outputTokens: 2 });
  });

  it("reports zero usage when the script has none", async () => {
    const provider = new FakeProvider().enqueue([{ type: "done", finishReason: "stop" }]);

    const response = await provider.generate(request);

    expect(response.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it("throws a scripted error from generate and ends a stream with it", async () => {
    const error = new MalformedResponseError("bad");
    const script = [{ type: "error", error }] as const;

    await expect(new FakeProvider().enqueue(script).generate(request)).rejects.toBe(error);
    expect(await collect(new FakeProvider().enqueue(script).stream(request))).toEqual(script);
  });

  it("turns a script without a terminal event into a malformed-response error", async () => {
    const provider = new FakeProvider().enqueue([{ type: "text-delta", text: "partial" }]);

    const events = await collect(provider.stream(request));

    const last = events[events.length - 1];
    expect(last?.type).toBe("error");
    expect(last?.type === "error" && last.error).toBeInstanceOf(MalformedResponseError);
  });

  it("emits nothing after the terminal event", async () => {
    const provider = new FakeProvider().enqueue([
      { type: "done", finishReason: "stop" },
      { type: "text-delta", text: "too late" },
    ]);

    expect(await collect(provider.stream(request))).toEqual([
      { type: "done", finishReason: "stop" },
    ]);
  });

  it("refuses streaming when the capability is off, before using a script", async () => {
    const provider = new FakeProvider({ capabilities: { streaming: false } }).enqueue([
      { type: "done", finishReason: "stop" },
    ]);

    await expect(collect(provider.stream(request))).rejects.toBeInstanceOf(
      UnsupportedCapabilityError,
    );
    await expect(provider.generate(request)).resolves.toMatchObject({ finishReason: "stop" });
  });

  it("refuses structured output when the capability is off", async () => {
    const provider = new FakeProvider({ capabilities: { structuredOutput: false } });

    await expect(
      provider.generate({ messages: request.messages, responseSchema: { type: "object" } }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);
  });

  it("does not record a request it refused as unsupported", async () => {
    const provider = new FakeProvider({ capabilities: { structuredOutput: false } });

    await expect(
      provider.generate({ messages: request.messages, responseSchema: { type: "object" } }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);

    expect(provider.requests).toEqual([]);
  });

  it("fails loudly when no script is left", async () => {
    await expect(new FakeProvider().generate(request)).rejects.toThrow(/no scripted answer/);
  });

  it("times out a stalled request after the configured limit", async () => {
    const provider = new FakeProvider({ requestTimeoutMs: 20 }).enqueue([{ type: "stall" }]);

    await expect(provider.generate(request)).rejects.toBeInstanceOf(TimeoutError);
  });

  it("times out a delay that outlasts the limit but not one that fits", async () => {
    const slow = new FakeProvider({ requestTimeoutMs: 30 }).enqueue([
      { type: "delay", ms: 500 },
      { type: "done", finishReason: "stop" },
    ]);
    const quick = new FakeProvider({ requestTimeoutMs: 500 }).enqueue([
      { type: "delay", ms: 5 },
      { type: "done", finishReason: "stop" },
    ]);

    await expect(slow.generate(request)).rejects.toBeInstanceOf(TimeoutError);
    await expect(quick.generate(request)).resolves.toMatchObject({ finishReason: "stop" });
  });

  it("cancels a stalled request through the abort signal", async () => {
    const provider = new FakeProvider().enqueue([{ type: "stall" }]);
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, 10);

    await expect(provider.generate(request, { signal: controller.signal })).rejects.toBeInstanceOf(
      CancelledError,
    );
  });

  it("does not play anything for an already aborted signal", async () => {
    const provider = new FakeProvider().enqueue([
      { type: "text-delta", text: "never" },
      { type: "done", finishReason: "stop" },
    ]);

    const events = await collect(provider.stream(request, { signal: AbortSignal.abort() }));

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("error");
  });

  it("reports declared capabilities as a copy", async () => {
    const provider = new FakeProvider({ capabilities: { imageInput: false } });

    const capabilities = await provider.getCapabilities();

    expect(capabilities.imageInput).toBe(false);
    expect(capabilities.streaming).toBe(true);
  });
});
