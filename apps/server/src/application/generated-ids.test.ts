import { parseAntonEvent } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { createIdGenerator } from "../ids/create-id-generator.js";

describe("generated ids", () => {
  it("fit the event schema id patterns, including the run prefix", () => {
    const ids = createIdGenerator();

    const result = parseAntonEvent({
      type: "run.started",
      version: 1,
      runId: ids.next("run"),
      conversationId: ids.next("conv"),
      seq: 1,
      timestamp: "2026-01-02T03:04:05.678Z",
      payload: { userMessageId: ids.next("msg") },
    });

    expect(result.ok).toBe(true);
  });
});
