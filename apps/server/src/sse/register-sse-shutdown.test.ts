import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerSseShutdown } from "./register-sse-shutdown.js";

describe("registerSseShutdown", () => {
  it("closes all streams when the app closes", async () => {
    const app = Fastify();
    const registry = { closeAll: vi.fn(), tryAcquire: vi.fn(), size: 0 };
    registerSseShutdown(app, registry);

    await app.close();

    expect(registry.closeAll).toHaveBeenCalledTimes(1);
  });
});
