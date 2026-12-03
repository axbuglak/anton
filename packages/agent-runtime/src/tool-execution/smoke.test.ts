import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_RESULT_CHARS,
  DEFAULT_RUN_RESULT_BUDGET_CHARS,
  ToolPipelineError,
  createToolExecutor,
} from "../index.js";

describe("agent-runtime barrel", () => {
  it("exports the default limits", () => {
    expect(DEFAULT_MAX_RESULT_CHARS).toBe(20_000);
    expect(DEFAULT_RUN_RESULT_BUDGET_CHARS).toBe(200_000);
  });

  it("exports a typed pipeline error with a fixed message", () => {
    const error = new ToolPipelineError("intent_not_recorded");

    expect(error.code).toBe("intent_not_recorded");
    expect(error.name).toBe("ToolPipelineError");
    expect(error.message).toBe("The tool call could not be recorded, so it was not run.");
  });

  it("exposes the executor factory (stub until step B/C)", () => {
    expect(typeof createToolExecutor).toBe("function");
  });
});
