import type { Permission } from "@anton/domain";
import type { DefinedTool, ToolRegistry } from "@anton/tool-registry";
import type { MemoryService } from "../memory/index.js";
import { createObsidianCreateTool } from "./obsidian-create.js";
import { createObsidianReadTool } from "./obsidian-read.js";
import { createObsidianSearchTool } from "./obsidian-search.js";

/**
 * The vault tool definitions: search and read always, create only with both write switches on
 * (ADR-0033). Registered is not runnable: `files.write` is never part of the grant below, and
 * the default policy denies medium risk, so the model is not offered a tool whose permission the
 * run does not hold. One list for the registration below and for the Obsidian integration (P7-06).
 */
export function obsidianToolDefinitions(
  memory: Pick<MemoryService, "search" | "notes" | "createNote">,
): readonly DefinedTool[] {
  const tools = [createObsidianSearchTool(memory), createObsidianReadTool(memory.notes)];
  const { createNote } = memory;
  if (createNote !== undefined) tools.push(createObsidianCreateTool({ createNote }));
  return tools;
}

/**
 * Registers the vault tools. Call it only when a vault is configured and opened: without one the
 * tools are absent, so the model is never offered a tool that can only fail. Call it before the
 * chat services are created (they decide on `search_tools` from the registry's contents).
 */
export function registerObsidianTools(
  registry: ToolRegistry,
  memory: Pick<MemoryService, "search" | "notes" | "createNote">,
): void {
  // Throws duplicate_tool_id when called twice on one registry: call it once per registry.
  for (const tool of obsidianToolDefinitions(memory)) registry.register(tool);
}

const MEMORY_READ: Permission = "memory.read";

/**
 * Registers the vault tools when there is a vault and a registry, and returns what every run is
 * granted: exactly `memory.read` then (never `files.write`, ADR-0033), nothing otherwise. The result is a copy that cannot be
 * changed afterwards (a frozen Set still accepts `add`, so its mutators throw).
 */
export function registerVaultToolsAndGrants(
  registry: ToolRegistry | undefined,
  memory: Pick<MemoryService, "search" | "notes" | "createNote"> | undefined,
): ReadonlySet<Permission> {
  const granted = new Set<Permission>();
  if (registry !== undefined && memory !== undefined) {
    registerObsidianTools(registry, memory);
    granted.add(MEMORY_READ);
  }
  return lockedCopy(granted);
}

function lockedCopy(values: ReadonlySet<Permission>): ReadonlySet<Permission> {
  const copy = new Set(values);
  const refuse = (): never => {
    throw new TypeError("The granted permissions cannot be changed.");
  };
  Object.defineProperties(copy, {
    add: { value: refuse },
    delete: { value: refuse },
    clear: { value: refuse },
  });
  return Object.freeze(copy);
}
