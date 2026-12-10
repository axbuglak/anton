import { MEMORY_CATEGORIES, MEMORY_TOPICS } from "@anton/domain";
import { SCHEDULE_KINDS } from "@anton/jobs";
import type { SummaryDeclaration } from "@anton/policy";

/**
 * What an approval may show about each approvable tool, declared by the server and never taken
 * from model prose (ADR-0038). A note body or a memory text is shown as a size only: the exact
 * text is what P5-04 shows from the paused call itself.
 */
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
  ...["schedule.cancel", "schedule.pause", "schedule.resume"].map((toolId) => ({
    toolId,
    fields: [{ kind: "short_text" as const, argument: "scheduleId", label: "Schedule" }],
  })),
];

/** Permissions only an approved call may hold for itself, never part of a run's grant. */
export const PER_CALL_GRANTABLE_PERMISSIONS = new Set([
  "files.write",
  "memory.write",
  "schedule.write",
] as const);
