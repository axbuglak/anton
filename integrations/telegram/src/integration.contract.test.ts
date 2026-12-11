import { runIntegrationContractTests, createToolRegistry } from "@anton/tool-registry";
import type { IntegrationContractHarness, IntegrationFixture } from "@anton/tool-registry";
import { describe, expect, it, vi } from "vitest";
import { createRig, OWNER, TOKEN } from "./testing/rig.js";
import { textUpdate } from "./testing/fake-bot-api.js";

// P7-06 contract suite (ADR-0056) over the Telegram integration and a fake Bot API.

function build(config?: unknown): Promise<IntegrationFixture> {
  const rig = createRig(config === undefined ? {} : { config });
  const registry = createToolRegistry();
  return Promise.resolve({
    integration: rig.handle.integration,
    registry,
    // The open long poll is the handle this integration holds.
    openResources: () => rig.api.openPolls(),
    settle: () => Promise.resolve(),
    dispose: () => Promise.resolve(),
  });
}

const harness: IntegrationContractHarness = {
  create: () => build(),
  createWithConfig: (config) => build(config),
  invalidConfigs: [
    {
      config: { botToken: "canary-token-1", allowedUserIds: [1], allowedChatIds: [1] },
      canary: "canary-token-1",
    },
    {
      config: {
        botToken: TOKEN,
        allowedUserIds: [],
        allowedChatIds: [OWNER],
        extra: "canary-extra-2",
      },
      canary: "canary-extra-2",
    },
    {
      config: { botToken: TOKEN, allowedUserIds: [OWNER], allowedChatIds: [99999] },
      canary: "99999",
    },
    { config: {}, canary: "canary-none-3" },
  ],
  secrets: [TOKEN, "AAExampleTokenValueForTestsOnly"],
  mockedApi: {
    description: "an owner message is polled, handed to the chat use case once and answered",
    run: async () => {
      const rig = createRig();
      await rig.started();
      rig.api.push(textUpdate(10, OWNER, "hello"));
      await vi.waitFor(() => {
        expect(rig.captured.sends).toEqual([{ conversationId: "conv_1", text: "hello" }]);
      });
      await rig.handle.integration.stop();
    },
  },
};

runIntegrationContractTests("telegram", harness, { describe, it });
