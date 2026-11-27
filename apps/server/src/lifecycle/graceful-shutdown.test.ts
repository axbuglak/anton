import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../logging/create-logger.js";
import { installShutdownHandlers } from "./graceful-shutdown.js";

const SHORT_TIMEOUT_MS = 20;

function setup(close: () => Promise<unknown>) {
  const signals = new EventEmitter();
  const exit = vi.fn<(code: number) => void>();
  const server = { close: vi.fn(close) };
  const logger = createLogger({ level: "silent" });
  installShutdownHandlers({ server, logger, signals, exit, timeoutMs: SHORT_TIMEOUT_MS });
  return { signals, exit, server };
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

describe("installShutdownHandlers", () => {
  it.each(["SIGINT", "SIGTERM"] as const)("closes the server and exits 0 on %s", async (signal) => {
    const { signals, exit, server } = setup(() => Promise.resolve());

    signals.emit(signal);
    await flushMicrotasks();

    expect(server.close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("closes only once when several signals arrive", async () => {
    const { signals, exit, server } = setup(() => Promise.resolve());

    signals.emit("SIGINT");
    signals.emit("SIGTERM");
    await flushMicrotasks();

    expect(server.close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("exits 1 when closing fails", async () => {
    const { signals, exit } = setup(() => Promise.reject(new Error("close failed")));

    signals.emit("SIGTERM");
    await flushMicrotasks();

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("forces exit 1 when closing hangs past the timeout", async () => {
    const { signals, exit } = setup(() => new Promise(() => undefined));

    signals.emit("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, SHORT_TIMEOUT_MS * 3));

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
