import type { JsonObject } from "@anton/domain";
import type { ToolLogger } from "@anton/tool-registry";
import { describe, expect, it } from "vitest";
import { createBoundLogger } from "./bound-logger.js";

interface Captured {
  readonly level: string;
  readonly fields: JsonObject;
  readonly message: string;
}

function createCapturingLogger(): { logger: ToolLogger; captured: Captured[] } {
  const captured: Captured[] = [];
  const at =
    (level: string) =>
    (fields: JsonObject, message: string): void => {
      captured.push({ level, fields, message });
    };
  return {
    captured,
    logger: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") },
  };
}

describe("createBoundLogger", () => {
  it("adds the bound ids to every level and keeps the caller fields", () => {
    const { logger, captured } = createCapturingLogger();
    const bound = createBoundLogger(logger, {
      runId: "run_1",
      executionId: "exec_1",
      toolId: "clock.now",
    });

    bound.debug({ a: 1 }, "d");
    bound.info({ a: 2 }, "i");
    bound.warn({ a: 3 }, "w");
    bound.error({ a: 4 }, "e");

    expect(captured.map((line) => line.level)).toEqual(["debug", "info", "warn", "error"]);
    for (const line of captured) {
      expect(line.fields).toMatchObject({
        runId: "run_1",
        executionId: "exec_1",
        toolId: "clock.now",
      });
    }
    expect(captured[2]?.fields).toMatchObject({ a: 3 });
    expect(captured[2]?.message).toBe("w");
  });

  it("lets the bound ids win over caller fields, so a tool cannot spoof them", () => {
    const { logger, captured } = createCapturingLogger();
    const bound = createBoundLogger(logger, { runId: "run_real", toolId: "clock.now" });

    bound.info({ runId: "run_fake", toolId: "other.tool", executionId: "exec_fake" }, "spoof");

    expect(captured[0]?.fields).toMatchObject({ runId: "run_real", toolId: "clock.now" });
    // Not bound, so the caller value stays: only bound keys are protected.
    expect(captured[0]?.fields.executionId).toBe("exec_fake");
  });

  it("omits optional ids that were not given", () => {
    const { logger, captured } = createCapturingLogger();

    createBoundLogger(logger, { runId: "run_1" }).info({}, "m");

    expect(captured[0]?.fields).toEqual({ runId: "run_1" });
  });

  it("does not mutate the caller fields", () => {
    const { logger } = createCapturingLogger();
    const fields: JsonObject = { runId: "run_fake" };

    createBoundLogger(logger, { runId: "run_1" }).info(fields, "m");

    expect(fields).toEqual({ runId: "run_fake" });
  });
});
