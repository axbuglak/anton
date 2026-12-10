import {
  MAX_MCP_PIN_TOOLS,
  MCP_PIN_STATUSES,
  RepositoryError,
  type McpPinStore,
  type McpServerPin,
} from "@anton/domain";
import { describe, expect, it } from "vitest";

const H1 = "a".repeat(64);
const H2 = "b".repeat(64);
const AT = "2026-01-01T00:00:00.000Z";

function pin(overrides: Partial<McpServerPin> = {}): McpServerPin {
  return {
    serverId: "fake",
    identityHash: H1,
    toolListHash: H2,
    updatedAt: AT,
    tools: [
      { name: "echo", definitionHash: H1, status: "approved", suspiciousCodes: [] },
      {
        name: "evil",
        definitionHash: H2,
        status: "needs_review",
        suspiciousCodes: ["tool_chaining"],
      },
    ],
    ...overrides,
  };
}

function refused(action: () => unknown): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(RepositoryError);
    expect(error).toMatchObject({ code: "invalid_mcp_pin" });
    return;
  }
  expect.unreachable("expected invalid_mcp_pin");
}

/** The behavior every McpPinStore must have. */
export function runMcpPinStoreContract(name: string, make: () => McpPinStore): void {
  describe(`McpPinStore contract (${name})`, () => {
    it("returns undefined for an unknown server and round-trips a pin", () => {
      const store = make();
      expect(store.get("fake")).toBeUndefined();
      store.save(pin());
      expect(store.get("fake")).toEqual(pin());
    });

    it("save replaces the whole pin, tools included", () => {
      const store = make();
      store.save(pin());
      store.save(
        pin({
          toolListHash: H1,
          tools: [{ name: "only", definitionHash: H2, status: "rejected", suspiciousCodes: [] }],
        }),
      );
      expect(store.get("fake")?.tools.map((tool) => tool.name)).toEqual(["only"]);
      expect(store.get("fake")?.tools[0]?.status).toBe("rejected");
    });

    it("keeps servers apart and removes one without touching another", () => {
      const store = make();
      store.save(pin());
      store.save(pin({ serverId: "other" }));
      store.remove("fake");
      expect(store.get("fake")).toBeUndefined();
      expect(store.get("other")?.tools).toHaveLength(2);
    });

    it("does not alias what was saved or returned", () => {
      const store = make();
      const saved = pin();
      store.save(saved);
      const read = store.get("fake");
      (read?.tools as unknown[]).length = 0;
      expect(store.get("fake")?.tools).toHaveLength(2);
    });

    it("refuses invalid pins with a fixed code and stores nothing", () => {
      const store = make();
      refused(() => {
        store.save(pin({ serverId: "Bad Id" }));
      });
      refused(() => {
        store.save(pin({ identityHash: "xyz" }));
      });
      refused(() => {
        store.save(pin({ updatedAt: "yesterday" }));
      });
      refused(() => {
        store.save(
          pin({
            tools: [{ name: "a b", definitionHash: H1, status: "approved", suspiciousCodes: [] }],
          }),
        );
      });
      refused(() => {
        store.save(
          pin({
            tools: [
              { name: "a", definitionHash: H1, status: "approved", suspiciousCodes: [] },
              { name: "a", definitionHash: H2, status: "approved", suspiciousCodes: [] },
            ],
          }),
        );
      });
      refused(() => {
        store.save(
          pin({
            tools: [
              {
                name: "a",
                definitionHash: H1,
                status: "approved",
                suspiciousCodes: ["free text" as never],
              },
            ],
          }),
        );
      });
      refused(() => {
        store.get("../x");
      });
      expect(store.get("fake")).toBeUndefined();
    });

    it("returns tools sorted by name, whatever order they were saved in", () => {
      const store = make();
      const tool = (name: string) => ({
        name,
        definitionHash: H1,
        status: "approved" as const,
        suspiciousCodes: [],
      });
      store.save(pin({ tools: [tool("b"), tool("Z"), tool("a"), tool("_x")] }));
      expect(store.get("fake")?.tools.map((t) => t.name)).toEqual(["Z", "_x", "a", "b"]);
    });

    it("accepts exactly MAX_MCP_PIN_TOOLS tools and refuses one more", () => {
      const store = make();
      const many = (n: number) =>
        Array.from({ length: n }, (_, i) => ({
          name: `t${String(i)}`,
          definitionHash: H1,
          status: "needs_review" as const,
          suspiciousCodes: [] as never[],
        }));
      store.save(pin({ tools: many(MAX_MCP_PIN_TOOLS) }));
      expect(store.get("fake")?.tools).toHaveLength(MAX_MCP_PIN_TOOLS);
      refused(() => {
        store.save(pin({ tools: many(MAX_MCP_PIN_TOOLS + 1) }));
      });
    });

    it("refuses a name over 64 characters and a non-ASCII name; accepts 64", () => {
      const store = make();
      const named = (name: string) =>
        pin({ tools: [{ name, definitionHash: H1, status: "approved", suspiciousCodes: [] }] });
      store.save(named("a".repeat(64)));
      refused(() => {
        store.save(named("a".repeat(65)));
      });
      refused(() => {
        store.save(named("caf\u00e9"));
      });
      refused(() => {
        store.save(named("\u0430\u0431"));
      });
    });

    it("stores one tool per status, so the SQL list and the domain list cannot drift", () => {
      const store = make();
      const tools = MCP_PIN_STATUSES.map((status, i) => ({
        name: `t${String(i)}`,
        definitionHash: H1,
        status,
        suspiciousCodes: [],
      }));
      store.save(pin({ tools }));
      expect(store.get("fake")?.tools.map((t) => t.status)).toEqual([...MCP_PIN_STATUSES]);
    });

    it("a guarded save writes only when the stored tool-list hash is still the expected one", () => {
      const store = make();
      store.save(pin());
      expect(store.save(pin({ updatedAt: AT }), { expectedToolListHash: H1 })).toBe("stale");
      expect(store.get("fake")?.toolListHash).toBe(H2);
      expect(store.save(pin({ toolListHash: H1 }), { expectedToolListHash: H2 })).toBe("saved");
      expect(store.get("fake")?.toolListHash).toBe(H1);
      expect(store.save(pin({ serverId: "other" }), { expectedToolListHash: H1 })).toBe("stale");
      expect(store.get("other")).toBeUndefined();
    });

    it("lists the server ids that have a pin", () => {
      const store = make();
      store.save(pin({ serverId: "b" }));
      store.save(pin({ serverId: "a" }));
      expect(store.listServerIds()).toEqual(["a", "b"]);
    });
  });
}
