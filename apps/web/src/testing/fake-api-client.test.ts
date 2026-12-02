import { describe, expect, it, vi } from "vitest";
import { createFakeApiClient } from "./fake-api-client.js";

describe("createFakeApiClient", () => {
  it("fails loudly for calls that were not wired", () => {
    expect(() => createFakeApiClient().sendMessage("conv_A", "hi")).toThrow(/sendMessage/);
  });

  it("uses overrides for the wired methods and keeps getHealth", async () => {
    const cancelRun = vi.fn(() => Promise.resolve({ outcome: "cancel_requested" as const }));
    const client = createFakeApiClient(undefined, { cancelRun });

    await expect(client.cancelRun("run_A")).resolves.toEqual({ outcome: "cancel_requested" });
    expect(cancelRun).toHaveBeenCalledWith("run_A");
    await expect(client.getHealth()).resolves.toMatchObject({ status: "ok" });
  });
});
