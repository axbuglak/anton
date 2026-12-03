import { createRedactor } from "@anton/agent-runtime";
import { MIN_CONTEXT_BUDGET_TOKENS } from "../config/app-config.js";
import type { SystemPrompt } from "./chat-service.js";

// Shared test values for the chat service wiring. Excluded from the build (tsconfig.build.json).

/** Short and recognisable: tests assert it sits first in every request. */
export const TEST_SYSTEM_PROMPT: SystemPrompt = {
  text: "You are the test assistant.",
  versionId: "assistant-behavior@test",
};

/** The smallest budget the config accepts: plenty for tests, and a real number. */
export const TEST_CONTEXT_BUDGET_TOKENS = MIN_CONTEXT_BUDGET_TOKENS;

/** The production redactor with no extra literals. */
export const testRedactor = createRedactor({ literals: [] });
