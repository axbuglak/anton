import type { ModelRequest } from "@anton/model-providers";
import { describe, expect, it } from "vitest";
import { DRILL_APPROVE_COMMAND, DRILL_STALL_COMMAND, selectDrillScript } from "./drill-provider.js";

const NOW = Date.parse("2026-06-01T10:00:00.000Z");

function requestOf(text: string, lastRole: "user" | "tool" = "user"): ModelRequest {
  return {
    messages: [
      { role: "user", content: [{ type: "text", text }] },
      ...(lastRole === "tool"
        ? [
            {
              role: "tool" as const,
              toolCallId: "c",
              content: [{ type: "text" as const, text: "r" }],
            },
          ]
        : []),
    ],
  } as unknown as ModelRequest;
}

describe("drill provider script selection", () => {
  it("asks for the approval-gated tool with a future time", () => {
    const script = selectDrillScript(requestOf(`${DRILL_APPROVE_COMMAND} remind me`), () => NOW);
    const call = script.find((step) => step.type === "tool-call-complete");
    expect(call).toMatchObject({ toolCall: { name: "schedule.create" } });
    expect(JSON.stringify(call)).toContain("2026-06-02T10:00:00.000Z");
  });

  it("stalls on /stall, answers after a tool result, and answers plainly otherwise", () => {
    expect(selectDrillScript(requestOf(DRILL_STALL_COMMAND), () => NOW).at(-1)).toEqual({
      type: "stall",
    });
    expect(selectDrillScript(requestOf(DRILL_APPROVE_COMMAND, "tool"), () => NOW)[0]).toMatchObject(
      { text: "The tool returned a result." },
    );
    expect(selectDrillScript(requestOf("hi"), () => NOW)[0]).toMatchObject({
      text: "Drill answer.",
    });
  });
});
