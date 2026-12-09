import type { Permission } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { createToolDiscovery } from "../application/tool-discovery.js";
import { createNativeToolRegistry } from "./native-tools.js";
import { registerMemoryTools } from "./memory-tools.js";

// The real selector over the real tool metadata: which queries pick memory.search.
const GRANTED: ReadonlySet<Permission> = new Set<Permission>(["memory.read"]);

function offeredFor(userText: string): string[] {
  const registry = createNativeToolRegistry("test", { includeDevTools: true });
  registerMemoryTools(registry, {
    memory: {} as never,
    repositories: {} as never,
    rememberEnabled: false,
  });
  const selector = createToolDiscovery({ registry, maxOffered: 2, grantedPermissions: GRANTED });
  return selector
    .select({ runId: "run_1", userText, grantedPermissions: GRANTED })
    .map((tool) => tool.name);
}

describe("memory.search selection", () => {
  it.each([
    "what do you remember about my preferences",
    "search your memory for tea",
    "Woran kannst du dich erinnern, was ich mag?",
    "\u0447\u0442\u043e \u0432 \u043f\u0430\u043c\u044f\u0442\u0438 \u043e\u0431\u043e \u043c\u043d\u0435",
    "\u0437\u0433\u0430\u0434\u0430\u0439 \u0449\u043e \u044f \u043b\u044e\u0431\u043b\u044e",
  ])("offers it for: %s", (text) => {
    expect(offeredFor(text)).toContain("memory.search");
  });

  it("does not offer it for an unrelated question about the time", () => {
    expect(offeredFor("I know a good joke, tell me the time")).not.toContain("memory.search");
  });
});
