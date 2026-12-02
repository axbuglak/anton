import type { ModelProvider, ModelStreamEvent } from "@anton/model-providers";
import { describe, expect, it, vi } from "vitest";
import { EXIT_PROVIDER_FAILURE, runProviderAsk } from "./run-provider-ask.js";

// A real adapter always ends a stream with a terminal event, so a provider that does not has to
// be faked at the factory. This file is separate because vi.mock applies to the whole file.
const stubProvider: ModelProvider = {
  id: "stub",
  getCapabilities: () => Promise.reject(new Error("unused")),
  generate: () => Promise.reject(new Error("unused")),
  // eslint-disable-next-line @typescript-eslint/require-await -- an async generator is the contract
  async *stream(): AsyncGenerator<ModelStreamEvent> {
    yield { type: "text-delta", text: "partial" };
  },
};

vi.mock("../providers/create-model-provider.js", () => ({
  createModelProvider: () => stubProvider,
}));

describe("runProviderAsk: a stream with no terminal event", () => {
  it("is a failure, not a success", async () => {
    let stdout = "";
    let stderr = "";

    const exitCode = await runProviderAsk({
      argv: ["hello", "--stream"],
      env: {
        MODEL_PROVIDER: "ibm-gateway",
        IBM_GATEWAY_BASE_URL: "https://gateway.test",
        IBM_GATEWAY_API_KEY: "sk-fake-key-for-tests-1234",
        IBM_GATEWAY_MODEL: "claude-sonnet-5-5",
      },
      io: {
        stdout: { write: (text) => (stdout += text) },
        stderr: { write: (text) => (stderr += text) },
      },
    });

    expect(exitCode).toBe(EXIT_PROVIDER_FAILURE);
    expect(stdout).toBe("partial");
    expect(stderr).toContain("stream ended without a terminal event");
  });
});
