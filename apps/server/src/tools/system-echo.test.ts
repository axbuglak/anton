import { toolContractChecks } from "@anton/tool-registry";
import { describe, it } from "vitest";
import {
  SYSTEM_ECHO_MAX_TEXT_LENGTH,
  SYSTEM_ECHO_TOOL_ID,
  createSystemEchoTool,
} from "./system-echo.js";

describe(SYSTEM_ECHO_TOOL_ID, () => {
  for (const check of toolContractChecks(createSystemEchoTool(), {
    validInput: { text: "hello" },
    invalidInputs: [
      { text: "x".repeat(SYSTEM_ECHO_MAX_TEXT_LENGTH + 1) },
      { text: "hi", extra: 1 },
      {},
    ],
  })) {
    it(check.name, () => check.run());
  }
});
