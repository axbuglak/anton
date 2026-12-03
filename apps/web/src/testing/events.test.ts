import { antonEventSchema } from "@anton/shared";
import { beforeEach, describe, expect, it } from "vitest";
import {
  assistantMessage,
  delta,
  resetEventSeq,
  runCancelled,
  runCompleted,
  runFailed,
  runStarted,
  toolCompleted,
  toolRequested,
  toolStarted,
} from "./events.js";

beforeEach(resetEventSeq);

describe("event builders", () => {
  it("produce events the shared schema accepts", () => {
    const events = [
      runStarted(),
      delta(),
      assistantMessage(),
      runCompleted(),
      runFailed(),
      runFailed({ messageId: null }),
      runCancelled(),
      runCancelled({ messageId: null }),
      toolRequested(),
      toolRequested({ toolId: null }),
      toolStarted(),
      toolCompleted(),
      toolCompleted({ toolId: null, outcome: { status: "rejected", reason: "unknown_tool" } }),
    ];
    for (const event of events) {
      expect(antonEventSchema.safeParse(event).success, event.type).toBe(true);
    }
  });

  it("increments seq per event and honours an explicit seq", () => {
    expect([runStarted().seq, delta().seq, delta().seq]).toEqual([1, 2, 3]);
    expect(delta("x", { seq: 10 }).seq).toBe(10);
    expect(delta().seq).toBe(11);
  });

  it("applies overrides to ids and text", () => {
    const event = delta("abc", { runId: "run_OTHER", messageId: "msg_OTHER" });
    expect(event.runId).toBe("run_OTHER");
    expect(event.payload).toEqual({ messageId: "msg_OTHER", text: "abc" });
  });
});
