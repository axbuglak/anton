import {
  HOME_ASSISTANT_DOMAIN_RISK,
  HOME_ASSISTANT_UNKNOWN_DOMAIN_RISK,
} from "@anton/integration-home-assistant";
import { MEMORY_CATEGORIES, MEMORY_TOPICS } from "@anton/domain";
import { SCHEDULE_KINDS } from "@anton/jobs";
import type { SummaryDeclaration } from "@anton/policy";

/**
 * What an approval may show about each approvable tool, declared by the server and never taken
 * from model prose (ADR-0038). A note body or a memory text is shown as a size only: the exact
 * text is what P5-04 shows from the paused call itself.
 */
/** Whether a tool's approval summary shows everything that matters. Unknown tool: false. */
export function isSummaryFullyShown(toolId: string): boolean {
  return (
    APPROVAL_SUMMARIES.find((declaration) => declaration.toolId === toolId)?.fullyShown === true
  );
}

export const APPROVAL_SUMMARIES: readonly SummaryDeclaration[] = [
  {
    toolId: "obsidian.create",
    fields: [
      { kind: "short_text", argument: "folder", label: "Folder" },
      { kind: "length", argument: "body", label: "Body" },
    ],
  },
  {
    toolId: "memory.remember",
    fields: [
      { kind: "enum", argument: "category", label: "Category", values: [...MEMORY_CATEGORIES] },
      { kind: "enum", argument: "topic", label: "Topic", values: [...MEMORY_TOPICS] },
      { kind: "length", argument: "content", label: "Content" },
    ],
  },
  {
    toolId: "schedule.create",
    fields: [
      { kind: "enum", argument: "type", label: "Type", values: [...SCHEDULE_KINDS] },
      { kind: "short_text", argument: "timezone", label: "Timezone" },
      { kind: "length", argument: "message", label: "Message" },
    ],
  },
  {
    // The user decides on the entity id, the service and the NAMES of the data fields. The
    // friendly name Home Assistant gives the entity is untrusted and is not shown here. The risk
    // line comes from the same closed table the policy engine uses (ADR-0058).
    toolId: "homeassistant.call_service",
    fields: [
      { kind: "short_text", argument: "entityId", label: "Entity", maxChars: 80 },
      { kind: "short_text", argument: "service", label: "Service", maxChars: 64 },
      { kind: "keys", argument: "data", label: "Data fields" },
      {
        kind: "risk_by_prefix",
        argument: "entityId",
        label: "Action risk",
        risks: HOME_ASSISTANT_DOMAIN_RISK,
        fallback: HOME_ASSISTANT_UNKNOWN_DOMAIN_RISK,
      },
    ],
  },
  // The one argument is an id, shown in full: these are the only tools a client without the exact
  // arguments may approve (ADR-0057). Every other declaration above shows a size or key names only.
  ...["schedule.cancel", "schedule.pause", "schedule.resume"].map((toolId) => ({
    toolId,
    fields: [{ kind: "short_text" as const, argument: "scheduleId", label: "Schedule" }],
    fullyShown: true as const,
  })),
];

/** Permissions only an approved call may hold for itself, never part of a run's grant. */
export const PER_CALL_GRANTABLE_PERMISSIONS = new Set([
  "files.write",
  "memory.write",
  "schedule.write",
  // Controlling the home is never part of a run's grant: only a consumed approval supplies it.
  "homeassistant.control",
] as const);

const SUMMARY_RISK = /Action risk: (low|medium|high)(?:;|$)/;
const RISK_RANK = { low: 0, medium: 1, high: 2 } as const;

/**
 * The risk an approval card shows: the tool's static risk, raised by the argument-aware "Action
 * risk" line the SERVER wrote into the summary (a lock is high although the tool is medium). It
 * only ever raises, and the summary is server-built, never model text (ADR-0038, ADR-0058).
 */
export function effectiveRisk(
  toolRisk: "low" | "medium" | "high",
  summary: string,
): "low" | "medium" | "high" {
  const found = SUMMARY_RISK.exec(summary)?.[1] as keyof typeof RISK_RANK | undefined;
  return found !== undefined && RISK_RANK[found] > RISK_RANK[toolRisk] ? found : toolRisk;
}
