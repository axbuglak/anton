import { describe, expect, it, vi } from "vitest";
import { createSseConnectionRegistry } from "./sse-connection-registry.js";

describe("createSseConnectionRegistry", () => {
  it("refuses connections beyond the cap and frees slots on release", () => {
    const registry = createSseConnectionRegistry({ maxConnections: 2 });

    const first = registry.tryAcquire(() => undefined);
    const second = registry.tryAcquire(() => undefined);

    expect(registry.size).toBe(2);
    expect(registry.tryAcquire(() => undefined)).toBeNull();

    first?.release();

    expect(registry.size).toBe(1);
    expect(registry.tryAcquire(() => undefined)).not.toBeNull();
    expect(second).not.toBeNull();
  });

  it("makes release idempotent", () => {
    const registry = createSseConnectionRegistry({ maxConnections: 1 });
    const handle = registry.tryAcquire(() => undefined);
    handle?.release();
    const other = registry.tryAcquire(() => undefined);

    handle?.release();

    expect(registry.size).toBe(1);
    other?.release();
    expect(registry.size).toBe(0);
  });

  it("calls each close callback once on closeAll and refuses later connections", () => {
    const registry = createSseConnectionRegistry({ maxConnections: 5 });
    const first = vi.fn();
    const second = vi.fn();
    registry.tryAcquire(first);
    registry.tryAcquire(second);

    registry.closeAll();
    registry.closeAll();

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(registry.size).toBe(0);
    expect(registry.tryAcquire(() => undefined)).toBeNull();
  });

  it("lets a close callback release its own slot", () => {
    const registry = createSseConnectionRegistry({ maxConnections: 5 });
    const holder: { handle: { release(): void } | null } = { handle: null };
    holder.handle = registry.tryAcquire(() => {
      holder.handle?.release();
    });

    expect(() => {
      registry.closeAll();
    }).not.toThrow();
    expect(registry.size).toBe(0);
  });

  it("keeps closing after a callback throws and reports the error", () => {
    const onError = vi.fn();
    const registry = createSseConnectionRegistry({ maxConnections: 5, onError });
    const failure = new Error("close failed");
    const after = vi.fn();
    registry.tryAcquire(() => {
      throw failure;
    });
    registry.tryAcquire(after);

    registry.closeAll();

    expect(after).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
  });
});
