import type { ResumeState } from "@anton/agent-runtime";
import { z } from "zod";
import type { Message, StoredMessage, ToolCall, Usage } from "@anton/domain";

/** What a resumed run needs from storage, rebuilt without any in-memory loop state (ADR-0039). */
export interface RebuiltRun {
  /** History up to and including the user message that started the run. */
  readonly history: readonly StoredMessage[];
  /** The stored messages of the run after the user message, as the model saw them. */
  readonly roundMessages: readonly Message[];
  readonly resume: ResumeState;
}

// The stored metadata is JSON written by this server, but it is read back across a process
// boundary, so it is validated rather than cast.
const storedUsageSchema = z.object({
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  costUsd: z.number().min(0).optional(),
});

function usageOf(row: StoredMessage): Usage | null {
  const parsed = storedUsageSchema.safeParse(row.providerMetadata?.["usage"]);
  if (!parsed.success) return null;
  const { inputTokens, outputTokens, costUsd } = parsed.data;
  return { inputTokens, outputTokens, ...(costUsd === undefined ? {} : { costUsd }) };
}

function sumUsage(rows: readonly StoredMessage[]): Usage | null {
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd: number | undefined;
  for (const row of rows) {
    const usage = usageOf(row);
    if (usage === null) continue;
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
    if (usage.costUsd !== undefined) costUsd = (costUsd ?? 0) + usage.costUsd;
  }
  // Nothing real was reported: stay null, never an invented zero.
  if (inputTokens === 0 && outputTokens === 0) return null;
  return { inputTokens, outputTokens, ...(costUsd === undefined ? {} : { costUsd }) };
}

/**
 * Pure. Finds the round a paused run stopped in from the stored rows: the last settled assistant
 * message with tool calls, and the calls of it that have no stored result yet. Returns undefined
 * when the rows do not describe a paused round (nothing to resume: the caller fails closed).
 */
export function rebuildRun(
  rows: readonly StoredMessage[],
  userMessageId: string,
): RebuiltRun | undefined {
  const userIndex = rows.findIndex((row) => row.id === userMessageId);
  if (userIndex < 0) return undefined;
  const history = rows.slice(0, userIndex + 1);
  const after = rows.slice(userIndex + 1).filter((row) => row.status === "complete");

  const rounds = after.filter(
    (row) => row.message.role === "assistant" && row.message.toolCalls.length > 0,
  );
  const lastRound = rounds.at(-1);
  if (lastRound === undefined || lastRound.message.role !== "assistant") return undefined;

  const answered = new Set(
    after.flatMap((row) => (row.message.role === "tool" ? [row.message.toolCallId] : [])),
  );
  const pendingCalls: ToolCall[] = lastRound.message.toolCalls.filter(
    (call) => !answered.has(call.id),
  );
  if (pendingCalls.length === 0) return undefined;

  return {
    history,
    roundMessages: after.map((row) => row.message),
    resume: {
      roundMessageId: lastRound.id,
      pendingCalls,
      roundsDone: rounds.length - 1,
      executionsRecorded: after.filter((row) => row.message.role === "tool").length,
      usage: sumUsage(rounds),
    },
  };
}
