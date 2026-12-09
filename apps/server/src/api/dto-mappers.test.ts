import {
  assistantMessage,
  systemMessage,
  toolResultMessage,
  userMessage,
  type Conversation,
  type Message,
  type MessageStatus,
  type Run,
  type ToolExecution,
  type StoredMessage,
} from "@anton/domain";
import {
  conversationDtoSchema,
  messageDtoSchema,
  runDtoSchema,
  safeRunError,
  RUN_ERROR_CODES,
} from "@anton/shared";
import { describe, expect, it } from "vitest";
import { toConversationDto, toMessageDto, toRunDto } from "./dto-mappers.js";
import type { ToolPreviewContext } from "./dto-mappers.js";

const SECRET_MARKER = "SECRET-MARKER-9f3a";
const CREATED_AT = "2026-01-01T00:00:00.000Z";

const conversation: Conversation = {
  id: "conv_01HZX3Y0A1B2C3D4E5F6G7H8J9",
  title: "Plan",
  createdAt: CREATED_AT,
  updatedAt: "2026-01-02T00:00:00.000Z",
  archivedAt: null,
  retrievalEnabled: null,
};

function stored(message: Message, status: MessageStatus = "complete"): StoredMessage {
  return {
    id: "msg_01HZX3Y0A1B2C3D4E5F6G7H8J9",
    conversationId: conversation.id,
    sequence: 3,
    message,
    status,
    providerMetadata: { providerId: SECRET_MARKER, usage: { inputTokens: 1 } },
    createdAt: CREATED_AT,
  };
}

// Parsing with the strict schema makes any leaked extra field a test failure.
const REDACTED_KEY = "sk-abcdefghijklmnopqrstuvwxyz0123";

function previewContext(execution: ToolExecution | null = null): ToolPreviewContext {
  return {
    redact: (text) => text.replaceAll(REDACTED_KEY, "[REDACTED]"),
    findExecution: () => execution,
  };
}

function mapMessage(message: Message, status?: MessageStatus) {
  return messageDtoSchema.parse(toMessageDto(stored(message, status), previewContext()));
}

describe("toConversationDto", () => {
  it("maps an active conversation without a run", () => {
    const dto = conversationDtoSchema.parse(toConversationDto(conversation, null));
    expect(dto).toEqual({ ...conversation, activeRunId: null });
  });

  it("carries the active run id", () => {
    const dto = conversationDtoSchema.parse(toConversationDto(conversation, "run_ABC"));
    expect(dto.activeRunId).toBe("run_ABC");
  });

  it("carries archivedAt of an archived conversation", () => {
    const archivedAt = "2026-01-03T00:00:00.000Z";
    const dto = conversationDtoSchema.parse(
      toConversationDto({ ...conversation, archivedAt }, null),
    );
    expect(dto.archivedAt).toBe(archivedAt);
  });

  it("does not copy fields the domain object may gain", () => {
    const withExtra = { ...conversation, internalNote: SECRET_MARKER } as Conversation;
    expect(JSON.stringify(toConversationDto(withExtra, null))).not.toContain(SECRET_MARKER);
  });
});

describe("toMessageDto", () => {
  it("maps a user message", () => {
    expect(mapMessage(userMessage("hello"))).toEqual({
      id: "msg_01HZX3Y0A1B2C3D4E5F6G7H8J9",
      conversationId: conversation.id,
      sequence: 3,
      role: "user",
      status: "complete",
      text: "hello",
      toolCalls: [],
      toolResult: null,
      createdAt: CREATED_AT,
    });
  });

  it("describes the tool calls of an assistant message with redacted, capped arguments", () => {
    const message = assistantMessage("answer", [
      { id: "call_1", name: "system.get_time", arguments: { note: REDACTED_KEY } },
      { id: "call_2", name: "Not A Tool ID <b>", arguments: { text: "x".repeat(5000) } },
    ]);
    const dto = mapMessage(message);
    expect(dto.text).toBe("answer");
    expect(dto.toolCalls[0]).toEqual({
      id: "call_1",
      toolName: "system.get_time",
      argumentsPreview: '{"note":"[REDACTED]"}',
    });
    expect(dto.toolCalls[1]?.toolName).toBeNull();
    expect(dto.toolCalls[1]?.argumentsPreview).toHaveLength(2000);
    expect(JSON.stringify(dto)).not.toContain(REDACTED_KEY);
  });

  it("does not cut a surrogate pair at the preview cap", () => {
    const emoji = String.fromCodePoint(0x1f600);
    const dto = mapMessage(
      assistantMessage("", [
        { id: "c", name: "system.echo", arguments: { t: "a".repeat(1980) + emoji.repeat(20) } },
      ]),
    );
    const preview = dto.toolCalls[0]?.argumentsPreview ?? "";
    expect(preview.length).toBeLessThanOrEqual(2000);
    expect(preview.endsWith("… [cut]")).toBe(true);
    expect(preview.replace("… [cut]", "")).not.toMatch(/[\ud800-\udbff]$/);
  });

  it("keeps system text internal and shows a tool message as a redacted, framed-data preview", () => {
    const system = mapMessage(systemMessage(`prompt ${SECRET_MARKER}`));
    expect(system).toMatchObject({ role: "system", text: "" });
    expect(JSON.stringify(system)).not.toContain(SECRET_MARKER);

    const framed = `<anton:tool-result tool="x" status="ok">\nlabel\n<data>\n{"k":"${REDACTED_KEY}"}\n</data>\n</anton:tool-result>`;
    const execution = {
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:00.250Z",
    } as ToolExecution;
    const result = messageDtoSchema.parse(
      toMessageDto(
        {
          ...stored(toolResultMessage("call_1", framed)),
          providerMetadata: { toolExecutionId: "tex_1", callOrdinal: 1, outcome: "succeeded" },
        },
        previewContext(execution),
      ),
    );
    expect(result.text).toBe("");
    expect(result.toolResult).toEqual({
      toolCallId: "call_1",
      status: "succeeded",
      durationMs: 250,
      preview: '{"k":"[REDACTED]"}',
    });
  });

  it("falls back to failed with no duration when a tool row has no usable metadata", () => {
    const dto = mapMessage(toolResultMessage("call_1", "plain"));
    expect(dto.toolResult).toEqual({
      toolCallId: "call_1",
      status: "failed",
      durationMs: null,
      preview: "plain",
    });
  });

  it("concatenates text parts and omits image parts", () => {
    const dto = mapMessage({
      role: "user",
      content: [
        { type: "text", text: "look " },
        { type: "image", reference: "img_secret_ref", mediaType: "image/png" },
        { type: "text", text: "here" },
      ],
    });
    expect(dto.text).toBe("look here");
    expect(JSON.stringify(dto)).not.toContain("img_secret_ref");
  });

  it("gives an image-only message empty text", () => {
    const dto = mapMessage({
      role: "user",
      content: [{ type: "image", reference: "img_1", mediaType: "image/png" }],
    });
    expect(dto.text).toBe("");
  });

  it("gives an assistant message without content empty text", () => {
    expect(mapMessage(assistantMessage("")).text).toBe("");
  });

  it.each(["streaming", "complete", "failed", "cancelled"] as const)(
    "passes status %s through",
    (status) => {
      expect(mapMessage(assistantMessage("partial"), status)).toMatchObject({
        status,
        text: "partial",
      });
    },
  );

  it("keeps the partial text of a failed or cancelled message", () => {
    expect(mapMessage(assistantMessage("half an ans"), "failed").text).toBe("half an ans");
    expect(mapMessage(assistantMessage("half an ans"), "cancelled").text).toBe("half an ans");
  });

  it("never exposes provider metadata", () => {
    const hostile: StoredMessage = {
      ...stored(assistantMessage("ok")),
      providerMetadata: { providerId: SECRET_MARKER, nested: { token: SECRET_MARKER } },
    };
    const serialized = JSON.stringify(toMessageDto(hostile, previewContext()));
    expect(serialized).not.toContain(SECRET_MARKER);
    expect(serialized).not.toContain("providerMetadata");
    expect(serialized).not.toContain("usage");
  });

  it("maps a message without provider metadata", () => {
    const noMetadata: StoredMessage = { ...stored(userMessage("hi")), providerMetadata: null };
    expect(messageDtoSchema.parse(toMessageDto(noMetadata, previewContext())).text).toBe("hi");
  });
});

const RUN_ID = "run_01HZX3Y0A1B2C3D4E5F6G7H8J9";

const runningRun: Run = {
  id: RUN_ID,
  conversationId: conversation.id,
  status: "model_running",
  providerId: SECRET_MARKER,
  modelId: `model-${SECRET_MARKER}`,
  userMessageId: "msg_01HZX3Y0A1B2C3D4E5F6G7H8J0",
  assistantMessageId: "msg_01HZX3Y0A1B2C3D4E5F6G7H8J1",
  startedAt: CREATED_AT,
  updatedAt: "2026-01-02T00:00:00.000Z",
  completedAt: null,
  errorCode: null,
  errorRetryable: null,
  finishReason: null,
  usage: null,
};

// Parsing with the strict schema makes any leaked extra field a test failure.
function mapRun(run: Run) {
  return runDtoSchema.parse(toRunDto(run));
}

describe("toRunDto", () => {
  it("maps a transient run with explicit nulls", () => {
    expect(mapRun(runningRun)).toEqual({
      id: RUN_ID,
      conversationId: conversation.id,
      status: "model_running",
      startedAt: CREATED_AT,
      updatedAt: "2026-01-02T00:00:00.000Z",
      completedAt: null,
      error: null,
      finishReason: null,
      usage: null,
      userMessageId: "msg_01HZX3Y0A1B2C3D4E5F6G7H8J0",
      assistantMessageId: "msg_01HZX3Y0A1B2C3D4E5F6G7H8J1",
      sources: [],
    });
  });

  it("maps a completed run with its finish reason and usage", () => {
    const dto = mapRun({
      ...runningRun,
      status: "completed",
      completedAt: "2026-01-02T00:00:01.000Z",
      finishReason: "length",
      usage: { inputTokens: 5, outputTokens: 7, costUsd: 0.25 },
    });
    expect(dto).toMatchObject({
      status: "completed",
      completedAt: "2026-01-02T00:00:01.000Z",
      finishReason: "length",
      usage: { inputTokens: 5, outputTokens: 7, costUsd: 0.25 },
      error: null,
    });
  });

  it("omits costUsd when the provider reported none", () => {
    const dto = mapRun({
      ...runningRun,
      status: "completed",
      completedAt: CREATED_AT,
      finishReason: "stop",
      usage: { inputTokens: 1, outputTokens: 2 },
    });
    expect(dto.usage).toEqual({ inputTokens: 1, outputTokens: 2 });
  });

  it.each(RUN_ERROR_CODES)("builds the %s error text from the fixed table", (code) => {
    const dto = mapRun({
      ...runningRun,
      status: "failed",
      completedAt: CREATED_AT,
      errorCode: code,
      errorRetryable: true,
    });
    expect(dto.error).toEqual(safeRunError(code, true));
  });

  it("carries the retryable flag, and treats a missing one as not retryable", () => {
    const failed: Run = {
      ...runningRun,
      status: "failed",
      completedAt: CREATED_AT,
      errorCode: "timeout",
      errorRetryable: false,
    };
    expect(mapRun(failed).error?.retryable).toBe(false);
    expect(mapRun({ ...failed, errorRetryable: null }).error?.retryable).toBe(false);
  });

  it.each(["cancelled", "interrupted"] as const)(
    "maps a %s run without error or usage",
    (status) => {
      const dto = mapRun({ ...runningRun, status, completedAt: CREATED_AT });
      expect(dto).toMatchObject({ status, error: null, usage: null, finishReason: null });
    },
  );

  it("keeps provider id, model id and unknown fields out of the DTO", () => {
    const withExtra = { ...runningRun, internalNote: SECRET_MARKER } as Run;
    const serialized = JSON.stringify(toRunDto(withExtra));
    expect(serialized).not.toContain(SECRET_MARKER);
    expect(serialized).not.toContain("providerId");
    expect(serialized).not.toContain("modelId");
  });

  it("does not copy extra keys of a stored usage object", () => {
    const hostile = {
      ...runningRun,
      status: "completed",
      completedAt: CREATED_AT,
      finishReason: "stop",
      usage: { inputTokens: 1, outputTokens: 2, rawBody: SECRET_MARKER },
    } as Run;
    expect(JSON.stringify(toRunDto(hostile))).not.toContain(SECRET_MARKER);
  });
});
