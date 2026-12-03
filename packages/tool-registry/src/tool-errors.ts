export type ToolRegistryErrorCode =
  "invalid_tool_definition" | "duplicate_tool_id" | "unknown_tool" | "registry_full";

// Fixed text only: a tool ID, description or schema value never ends up in an error message.
const FIXED_MESSAGES: Record<ToolRegistryErrorCode, string> = {
  invalid_tool_definition: "The tool definition is invalid.",
  duplicate_tool_id: "A tool with this ID is already registered.",
  unknown_tool: "No tool with this ID is registered.",
  registry_full: "The tool registry has reached its maximum size.",
};

export class ToolRegistryError extends Error {
  readonly code: ToolRegistryErrorCode;

  constructor(code: ToolRegistryErrorCode) {
    super(FIXED_MESSAGES[code]);
    // Not enumerable, so an error has no own properties beyond its documented fields.
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}
