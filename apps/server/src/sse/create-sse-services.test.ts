import { describe, expect, it } from "vitest";
import type { LogFields, Logger } from "../logging/logger.js";
import { createSseServices } from "./create-sse-services.js";
import { MAX_SSE_CONNECTIONS } from "./sse-constants.js";

function createRecordingLogger(): { logger: Logger; warnings: LogFields[] } {
  const warnings: LogFields[] = [];
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (fields) => {
      warnings.push(fields);
    },
    error: () => undefined,
    child: () => logger,
  };
  return { logger, warnings };
}

describe("createSseServices", () => {
  it("caps the registry at the connection ceiling", () => {
    const { registry } = createSseServices(createRecordingLogger());

    const handles = Array.from({ length: MAX_SSE_CONNECTIONS }, () =>
      registry.tryAcquire(() => undefined),
    );

    expect(handles.every((handle) => handle !== null)).toBe(true);
    expect(registry.tryAcquire(() => undefined)).toBeNull();
  });

  it("logs a failing close callback by class name only", () => {
    const { logger, warnings } = createRecordingLogger();
    const { registry } = createSseServices({ logger });
    registry.tryAcquire(() => {
      throw new TypeError("SECRET-marker");
    });

    registry.closeAll();

    expect(warnings).toEqual([{ errorName: "TypeError" }]);
  });

  it("schedules a repeating tick that can be cancelled", async () => {
    const { scheduleInterval } = createSseServices(createRecordingLogger());
    let ticks = 0;

    const cancel = scheduleInterval(() => {
      ticks += 1;
    }, 5);
    await new Promise((resolve) => setTimeout(resolve, 40));
    cancel();
    const afterCancel = ticks;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(afterCancel).toBeGreaterThan(0);
    expect(ticks).toBe(afterCancel);
  });
});
