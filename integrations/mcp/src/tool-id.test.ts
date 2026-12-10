import { describe, expect, it } from "vitest";
import { mcpToolId, toolIdSegment } from "./tool-id.js";

describe("MCP tool ids", () => {
  it("namespaces as mcp.<server>.<tool>", () => {
    expect(mcpToolId("files", "read_file")).toBe("mcp.files.read_file");
  });

  it("sanitizes names to the registry's segment grammar", () => {
    expect(mcpToolId("my-server", "Read.File-Now")).toBe("mcp.my_server.read_file_now");
    expect(toolIdSegment("9lives")).toBe("t_9lives");
    expect(toolIdSegment("__proto__")).toBe("proto");
  });

  it("refuses empty segments and ids over the wire length", () => {
    expect(mcpToolId("files", "---")).toBeUndefined();
    expect(mcpToolId("files", "x".repeat(60))).toBeUndefined();
  });

  it("can never produce an id outside the mcp namespace", () => {
    expect(mcpToolId("files", "system.get_time")).toBe("mcp.files.system_get_time");
  });
});
