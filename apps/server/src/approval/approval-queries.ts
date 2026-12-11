import type { Redactor } from "@anton/agent-runtime";
import { CanonicalJsonError, canonicalJson } from "@anton/domain";
import type {
  Approval,
  ApprovalRepository,
  ApprovalStatus,
  Clock,
  JsonObject,
  MessageRepository,
  RunRepository,
} from "@anton/domain";
import { ToolCallHashError, hashToolCall, toolCallHashesEqual } from "@anton/policy";
import { MAX_APPROVAL_ARGUMENT_CHARS } from "@anton/shared";
import type { ApprovalArguments, ApprovalDetail, ApprovalDto } from "@anton/shared";
import type { ToolCatalog } from "@anton/tool-registry";
import { effectiveRisk } from "./summaries.js";
import { HISTORY_READ_ROWS } from "../application/chat-limits.js";

export interface ApprovalQueryDeps {
  readonly approvals: Pick<ApprovalRepository, "get" | "listByStatus">;
  readonly runs: Pick<RunRepository, "get">;
  readonly messages: Pick<MessageRepository, "listRecent">;
  readonly catalog: Pick<ToolCatalog, "get" | "resolve">;
  readonly redact: Redactor;
  readonly clock: Clock;
}

export interface ApprovalQueries {
  list(status: ApprovalStatus, limit: number): { items: readonly ApprovalDto[]; hasMore: boolean };
  /**
   * Whether the persisted paused call still hashes to the approval and is shown in full. Checked
   * again at approve time, so swapped or unreadable arguments can never be approved.
   */
  isReviewable(id: string): boolean;
  /** Null for an unknown id. */
  detail(id: string): ApprovalDetail | null;
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The exact arguments of a pending approval, read at request time from the persisted paused call
 * (ADR-0040). Approval rows never hold them. The call is accepted only when its PARSED arguments
 * hash to the approval's own hash, the same hash the execution check uses, so what is shown is
 * what an approval would authorize. Never logged, never put in an event or a list.
 */
export function createApprovalQueries(deps: ApprovalQueryDeps): ApprovalQueries {
  function toDto(approval: Approval): ApprovalDto {
    const run = deps.runs.get(approval.runId);
    const tool = deps.catalog.get(approval.toolId);
    return {
      id: approval.id,
      runId: approval.runId,
      conversationId: run?.conversationId ?? null,
      toolId: approval.toolId,
      toolName: tool?.name ?? approval.toolId,
      // An unknown tool is shown with the strongest styling: fail loud, not quiet.
      risk: tool === undefined ? "high" : effectiveRisk(tool.risk, approval.summary),
      summary: approval.summary,
      status: approval.status,
      createdAt: approval.createdAt,
      expiresAt: approval.expiresAt,
      decidedAt: approval.decidedAt,
      overdue:
        approval.status === "pending" && approval.expiresAt <= deps.clock.now().toISOString(),
    };
  }

  function formatArguments(input: JsonObject): ApprovalArguments {
    let text: string;
    try {
      text = JSON.stringify(JSON.parse(canonicalJson(input)), null, 2);
    } catch (error) {
      if (error instanceof CanonicalJsonError) return { state: "unavailable" };
      throw error;
    }
    const masked = deps.redact(text);
    const truncated = masked.length > MAX_APPROVAL_ARGUMENT_CHARS;
    return {
      state: "shown",
      text: truncated ? masked.slice(0, MAX_APPROVAL_ARGUMENT_CHARS) : masked,
      truncated,
    };
  }

  function parsedInputOf(toolId: string, raw: JsonObject): JsonObject | undefined {
    const implementation = deps.catalog.resolve(toolId)?.implementation;
    if (implementation === undefined) return undefined;
    try {
      const result = implementation.parseInput(raw);
      if (!result.ok) return undefined;
      // The brand is a plain JSON object for every tool made by `defineTool` (ADR-0021).
      const value: unknown = result.value;
      return isPlainObject(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }

  function argumentsOf(approval: Approval): ApprovalArguments {
    if (approval.status !== "pending") return { state: "not_shown" };
    return verifiedArguments(approval);
  }

  function verifiedArguments(approval: Approval): ApprovalArguments {
    const run = deps.runs.get(approval.runId);
    if (run === null) return { state: "unavailable" };
    const rows = deps.messages.listRecent(run.conversationId, HISTORY_READ_ROWS);
    let sawCandidate = false;
    for (const row of [...rows].reverse()) {
      if (row.message.role !== "assistant") continue;
      for (const call of row.message.toolCalls) {
        if (call.name !== approval.toolId) continue;
        sawCandidate = true;
        const input = parsedInputOf(call.name, call.arguments);
        if (input === undefined) continue;
        let hash: string;
        try {
          hash = hashToolCall(call.name, input);
        } catch (error) {
          if (error instanceof CanonicalJsonError || error instanceof ToolCallHashError) continue;
          throw error;
        }
        if (toolCallHashesEqual(hash, approval.argumentsHash)) return formatArguments(input);
      }
    }
    return { state: sawCandidate ? "mismatch" : "unavailable" };
  }

  return {
    list: (status, limit) => {
      const rows = deps.approvals.listByStatus(status, limit + 1);
      return { items: rows.slice(0, limit).map(toDto), hasMore: rows.length > limit };
    },
    isReviewable: (id) => {
      const approval = deps.approvals.get(id);
      if (approval === null) return false;
      const shown = verifiedArguments(approval);
      return shown.state === "shown" && !shown.truncated;
    },
    detail: (id) => {
      const approval = deps.approvals.get(id);
      if (approval === null) return null;
      return {
        ...toDto(approval),
        argumentsHash: approval.argumentsHash,
        arguments: argumentsOf(approval),
      };
    },
  };
}
