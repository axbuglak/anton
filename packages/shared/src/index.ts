export const SHARED_PACKAGE_NAME = "@anton/shared";

export * from "./api/index.js";
export * from "./events/index.js";
// Re-exported so web clients import the event types from one package.
export type {
  AntonEvent,
  AntonEventInput,
  AntonEventType,
  ApprovalDecidedEvent,
  ApprovalRequiredEvent,
  AssistantDeltaEvent,
  AssistantMessageEvent,
  RunCancelledEvent,
  RunCompletedEvent,
  RunError,
  RunErrorCode,
  RunFailedEvent,
  RunStartedEvent,
  RunUsage,
  TerminalEventType,
  ToolCompletedEvent,
  ToolRequestedEvent,
  ToolStartedEvent,
} from "@anton/domain";
