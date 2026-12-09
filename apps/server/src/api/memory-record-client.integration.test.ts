import { ApiError, InvalidArgumentError, createApiClient } from "@anton/api-client";
import { describe, expect, it } from "vitest";
import { useApiHarness } from "./api-test-harness.js";

// The real client against the real app: the two sides agree on paths, methods and error codes.
const startHarness = useApiHarness();

describe("memory record client contract", { timeout: 20_000 }, () => {
  it("lists, edits, confirms, rejects and deletes through the typed client", async () => {
    const harness = await startHarness();
    const client = createApiClient({ baseUrl: `http://127.0.0.1:${String(harness.port)}` });
    const saved = harness.memoryRecords.remember({
      content: "I like jazz",
      category: "semantic",
      topic: "general",
      conversationId: "conv_x",
      sourceMessage: undefined,
    });
    if (saved.outcome !== "saved") throw new Error("seed");
    const { id } = saved.memory;

    expect((await client.listMemoryRecords({ status: "pending_review" })).items).toHaveLength(1);
    expect((await client.getMemoryRecord(id)).reviewStatus).toBe("pending_review");
    expect((await client.editMemoryRecord(id, { content: "I like blues" })).content).toBe(
      "I like blues",
    );
    expect((await client.confirmMemoryRecord(id)).reviewStatus).toBe("confirmed");
    expect((await client.rejectMemoryRecord(id)).reviewStatus).toBe("rejected");
    expect((await client.listMemoryRecords()).items).toEqual([]);
    expect(await client.deleteMemoryRecord(id)).toEqual({ outcome: "deleted" });

    await expect(client.getMemoryRecord(id)).rejects.toMatchObject({
      constructor: ApiError,
      status: 404,
      code: "memory_record_not_found",
    });
    await expect(client.getMemoryRecord("../x")).rejects.toBeInstanceOf(InvalidArgumentError);
  });
});
