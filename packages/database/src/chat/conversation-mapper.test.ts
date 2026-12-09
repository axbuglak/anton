import { CorruptRowError } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { mapConversationRow } from "./conversation-mapper.js";

const SECRET = "SECRET-title-marker";

const VALID_ROW = {
  id: "conv_01J0000000000000000000000A",
  title: "Plans",
  created_at: "2026-03-04T05:06:07.089Z",
  updated_at: "2026-03-04T05:06:08.000Z",
  archived_at: null,
  retrieval_enabled: null,
};

function catchError(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("mapConversationRow", () => {
  it("maps a valid row", () => {
    expect(mapConversationRow(VALID_ROW)).toEqual({
      id: VALID_ROW.id,
      title: "Plans",
      createdAt: VALID_ROW.created_at,
      updatedAt: VALID_ROW.updated_at,
      archivedAt: null,
      retrievalEnabled: null,
    });
  });

  it.each([
    [0, false],
    [1, true],
  ])("maps retrieval_enabled %s to %s", (stored, expected) => {
    expect(mapConversationRow({ ...VALID_ROW, retrieval_enabled: stored }).retrievalEnabled).toBe(
      expected,
    );
  });

  it("maps an archive time", () => {
    const archivedAt = "2026-03-05T00:00:00.000Z";
    expect(mapConversationRow({ ...VALID_ROW, archived_at: archivedAt }).archivedAt).toBe(
      archivedAt,
    );
  });

  it.each([
    ["created_at", { created_at: SECRET }],
    ["updated_at", { updated_at: "2026-03-04" }],
    ["archived_at", { archived_at: `2026-13-01T00:00:00.000Z ${SECRET}` }],
    ["title", { title: 42 }],
    ["id", { id: `msg_${SECRET}` }],
    ["created_at", { created_at: { [SECRET]: 1 } }],
    ["title", { title: { [SECRET]: 1 } }],
    ["archived_at", { archived_at: [SECRET] }],
    ["retrieval_enabled", { retrieval_enabled: 2 }],
    ["retrieval_enabled", { retrieval_enabled: SECRET }],
  ])("reports a corrupt %s without leaking content", (column, override) => {
    const error = catchError(() => mapConversationRow({ ...VALID_ROW, ...override }));
    expect(error).toBeInstanceOf(CorruptRowError);
    expect(error).toMatchObject({ code: "corrupt_row", column });
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(SECRET);
    expect((error as Error).stack).not.toContain(SECRET);
  });
});
