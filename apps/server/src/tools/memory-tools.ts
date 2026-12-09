import type { ChatRepositories, Permission } from "@anton/domain";
import type { MemoryRecordService } from "@anton/memory";
import type { ToolRegistry } from "@anton/tool-registry";
import { createMemoryRememberTool } from "./memory-remember.js";
import type { MemoryRememberDeps } from "./memory-remember.js";
import { createMemorySearchTool } from "./memory-search.js";

/**
 * Finds the message a memory may be traced to, from the server's own records and only in the
 * conversation of the call. The model supplies nothing: it is the user message that started the run. Another conversation, an unknown id and a missing run all give undefined.
 */
export function createSourceMessageFinder(
  repositories: Pick<ChatRepositories, "messages" | "runs">,
): MemoryRememberDeps["findSourceMessage"] {
  return ({ runId, conversationId }) => {
    const id = repositories.runs.get(runId)?.userMessageId ?? undefined;
    return id === undefined
      ? undefined
      : (repositories.messages.get(conversationId, id) ?? undefined);
  };
}

export interface MemoryToolOptions {
  readonly memory: MemoryRecordService;
  readonly repositories: Pick<ChatRepositories, "messages" | "runs">;
  /** The opt-in switch `MEMORY_REMEMBER_ENABLED`. False by default (ADR-0034). */
  readonly rememberEnabled: boolean;
}

/**
 * Registers `memory.search` always and `memory.remember` only with the opt-in switch. Returns the
 * permissions every run is granted for them: `memory.read` only. `memory.write` is never granted
 * here and the default policy denies medium risk, so `memory.remember` cannot run until P5-01
 * (ADR-0034). Call it once per registry, before the chat services are created.
 */
export function registerMemoryTools(
  registry: ToolRegistry | undefined,
  options: MemoryToolOptions | undefined,
): ReadonlySet<Permission> {
  if (registry === undefined || options === undefined) return new Set();
  registry.register(createMemorySearchTool(options.memory));
  if (options.rememberEnabled) {
    registry.register(
      createMemoryRememberTool({
        memory: options.memory,
        findSourceMessage: createSourceMessageFinder(options.repositories),
      }),
    );
  }
  return new Set<Permission>(["memory.read"]);
}
