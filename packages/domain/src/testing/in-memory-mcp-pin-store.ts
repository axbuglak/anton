import { assertValidMcpServerId, assertValidMcpServerPin } from "../mcp-pin.js";
import type { McpPinStore, McpServerPin } from "../mcp-pin.js";

function byName(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function copyOf(pin: McpServerPin): McpServerPin {
  return {
    ...pin,
    tools: pin.tools
      .map((tool) => ({ ...tool, suspiciousCodes: [...tool.suspiciousCodes] }))
      .sort(byName),
  };
}

/** Same observable behavior as the SQLite store; copies in and out so callers cannot alias state. */
export function createInMemoryMcpPinStore(): McpPinStore {
  const pins = new Map<string, McpServerPin>();
  return {
    get(serverId) {
      assertValidMcpServerId(serverId);
      const pin = pins.get(serverId);
      return pin === undefined ? undefined : copyOf(pin);
    },
    save(pin, guard) {
      assertValidMcpServerPin(pin);
      if (
        guard !== undefined &&
        pins.get(pin.serverId)?.toolListHash !== guard.expectedToolListHash
      ) {
        return "stale";
      }
      const previous = pins.get(pin.serverId);
      pins.set(pin.serverId, copyOf(pin));
      try {
        guard?.inTransaction?.();
      } catch (error) {
        if (previous === undefined) pins.delete(pin.serverId);
        else pins.set(pin.serverId, previous);
        throw error;
      }
      return "saved";
    },
    remove(serverId) {
      assertValidMcpServerId(serverId);
      pins.delete(serverId);
    },
    listServerIds: () => [...pins.keys()].sort(),
  };
}
