import { toolContractChecks } from "@anton/tool-registry";
import { describe, expect, it } from "vitest";
import { createGetTimeTool, GET_TIME_TOOL_ID } from "./get-time.js";

const FIXED = new Date("2026-12-07T13:03:09.000Z");
const context = { clock: { now: () => FIXED } };

async function run(raw: unknown): Promise<unknown> {
  const tool = createGetTimeTool();
  const parsed = tool.implementation.parseInput(raw);
  if (!parsed.ok) throw new Error("input should be valid");
  return tool.implementation.execute(parsed.value, {
    runId: "run_1",
    conversationId: "conv_1",
    signal: new AbortController().signal,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    ...context,
  });
}

describe(GET_TIME_TOOL_ID, () => {
  for (const check of toolContractChecks(createGetTimeTool(), {
    validInput: { timezone: "Europe/Berlin" },
    invalidInputs: [{ timezone: "Mars/Olympus_Mons" }, { timezone: 5 }, { extra: true }],
    context,
  })) {
    it(check.name, () => check.run());
  }

  it("is low risk and needs no permission", () => {
    const { metadata } = createGetTimeTool();
    expect(metadata.risk).toBe("low");
    expect(metadata.permissions).toEqual([]);
  });

  it("answers in UTC by default", async () => {
    await expect(run({})).resolves.toEqual({
      utc: "2026-12-07T13:03:09.000Z",
      timezone: "UTC",
      local: "2026-12-07 13:03:09",
    });
  });

  it("converts to the requested timezone", async () => {
    await expect(run({ timezone: "Asia/Tokyo" })).resolves.toMatchObject({
      timezone: "Asia/Tokyo",
      local: "2026-12-07 22:03:09",
    });
  });
});
