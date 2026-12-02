import {
  assistantMessage,
  systemMessage,
  toolResultMessage,
  userMessage,
  type Conversation,
  type Message,
  type MessageStatus,
  type StoredMessage,
} from "@anton/domain";
import { conversationDtoSchema, messageDtoSchema } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { toConversationDto, toMessageDto } from "./dto-mappers.js";

const SECRET_MARKER = "SECRET-MARKER-9f3a";
const CREATED_AT = "2026-01-01T00:00:00.000Z";

const conversation: Conversation = {
  id: "conv_01HZX3Y0A1B2C3D4E5F6G7H8J9",
  title: "Plan",
  createdAt: CREATED_AT,
  updatedAt: "2026-01-02T00:00:00.000Z",
  archivedAt: null,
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
function mapMessage(message: Message, status?: MessageStatus) {
  return messageDtoSchema.parse(toMessageDto(stored(message, status)));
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
      createdAt: CREATED_AT,
    });
  });

  it("maps an assistant message and hides its tool calls", () => {
    const message = assistantMessage("answer", [
      { id: "call_1", name: "obsidian.search", arguments: { query: SECRET_MARKER } },
    ]);
    const dto = mapMessage(message);
    expect(dto.role).toBe("assistant");
    expect(dto.text).toBe("answer");
    expect(JSON.stringify(dto)).not.toContain("obsidian.search");
    expect(JSON.stringify(dto)).not.toContain(SECRET_MARKER);
  });

  it("gives system and tool messages no text", () => {
    const system = mapMessage(systemMessage(`prompt ${SECRET_MARKER}`));
    const tool = mapMessage(toolResultMessage("call_1", `result ${SECRET_MARKER}`));
    expect(system).toMatchObject({ role: "system", text: "" });
    expect(tool).toMatchObject({ role: "tool", text: "" });
    expect(JSON.stringify([system, tool])).not.toContain(SECRET_MARKER);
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
    const serialized = JSON.stringify(toMessageDto(hostile));
    expect(serialized).not.toContain(SECRET_MARKER);
    expect(serialized).not.toContain("providerMetadata");
    expect(serialized).not.toContain("usage");
  });

  it("maps a message without provider metadata", () => {
    const noMetadata: StoredMessage = { ...stored(userMessage("hi")), providerMetadata: null };
    expect(messageDtoSchema.parse(toMessageDto(noMetadata)).text).toBe("hi");
  });
});
