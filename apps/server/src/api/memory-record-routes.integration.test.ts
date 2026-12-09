import { describe, expect, it } from "vitest";
import { MEMORY_RECORD_ERROR_CODES } from "@anton/domain";
import { memoryRecordDtoSchema } from "@anton/shared";
import { MEMORY_RECORD_ERROR_MAPPING } from "./error-mapping.js";
import { expectApiError, useApiHarness } from "./api-test-harness.js";
import type { ApiHarness } from "./api-test-harness.js";

const TEST_TIMEOUT_MS = 20_000;
const MEMORIES = "/api/v1/memories";
const SECRET_TEXT = "Zebrafish-route-marker";
const startHarness = useApiHarness();

function seed(harness: ApiHarness, content: string, inferred = false) {
  const outcome = harness.memoryRecords.remember({
    content,
    category: "semantic",
    topic: "general",
    conversationId: "conv_seed",
    sourceMessage: undefined,
  });
  if (outcome.outcome !== "saved") throw new Error("seed failed");
  if (!inferred) harness.memoryRecords.confirm(outcome.memory.id);
  return outcome.memory.id;
}

describe("memory record routes", { timeout: TEST_TIMEOUT_MS }, () => {
  it("lists with strict DTOs, filters by status and hides rejected by default", async () => {
    const harness = await startHarness();
    const confirmed = seed(harness, "I like tea");
    const pending = seed(harness, "I like jazz", true);
    const rejected = seed(harness, "I like rain", true);
    expect((await harness.json("POST", `${MEMORIES}/${rejected}/reject`)).status).toBe(200);

    const all = await harness.json("GET", MEMORIES);
    const ids = (all.body as { items: { id: string }[] }).items.map((item) => item.id);
    expect(ids.sort()).toEqual([confirmed, pending].sort());
    for (const item of (all.body as { items: unknown[] }).items) {
      expect(memoryRecordDtoSchema.safeParse(item).success).toBe(true);
    }
    const queue = await harness.json("GET", `${MEMORIES}?status=pending_review`);
    expect((queue.body as { items: { id: string }[] }).items.map((item) => item.id)).toEqual([
      pending,
    ]);
    const rejectedList = await harness.json("GET", `${MEMORIES}?status=rejected`);
    expect((rejectedList.body as { items: unknown[] }).items).toHaveLength(1);
  });

  it("pages with a cursor and refuses bad paging input", async () => {
    const harness = await startHarness();
    for (const text of ["fact one aaa", "fact two bbb", "fact three ccc"]) seed(harness, text);
    const first = await harness.json("GET", `${MEMORIES}?limit=2`);
    const page = first.body as { items: unknown[]; nextCursor: string | null };
    expect(page.items).toHaveLength(2);
    const second = await harness.json(
      "GET",
      `${MEMORIES}?limit=2&cursor=${encodeURIComponent(page.nextCursor ?? "")}`,
    );
    expect((second.body as { items: unknown[]; nextCursor: null }).items).toHaveLength(1);
    expectApiError(await harness.json("GET", `${MEMORIES}?limit=201`), 400, "validation_failed");
    expectApiError(await harness.json("GET", `${MEMORIES}?limit=0`), 400, "validation_failed");
    expectApiError(await harness.json("GET", `${MEMORIES}?status=weird`), 400, "validation_failed");
    expectApiError(await harness.json("GET", `${MEMORIES}?unknown=1`), 400, "validation_failed");
    expectApiError(await harness.json("GET", `${MEMORIES}?cursor=%21%21`), 400, "invalid_cursor");
  });

  it("walks the state machine: confirm, reject, confirm again, and refuses a repeat", async () => {
    const harness = await startHarness();
    const id = seed(harness, "I like jazz", true);
    const confirmed = await harness.json("POST", `${MEMORIES}/${id}/confirm`);
    expect(confirmed.status).toBe(200);
    expect((confirmed.body as { reviewStatus: string }).reviewStatus).toBe("confirmed");
    expectApiError(
      await harness.json("POST", `${MEMORIES}/${id}/confirm`),
      409,
      "memory_invalid_transition",
    );
    expect((await harness.json("POST", `${MEMORIES}/${id}/reject`)).status).toBe(200);
    expect(
      ((await harness.json("POST", `${MEMORIES}/${id}/confirm`)).body as { reviewStatus: string })
        .reviewStatus,
    ).toBe("confirmed");
  });

  it("edits text and category, keeps the user's confirmation, and refuses bad edits", async () => {
    const harness = await startHarness();
    const id = seed(harness, "I like jazz");
    const edited = await harness.json("PATCH", `${MEMORIES}/${id}`, {
      content: "I like blues",
      category: "episodic",
    });
    expect(edited.body).toMatchObject({
      content: "I like blues",
      category: "episodic",
      reviewStatus: "confirmed",
    });
    expect(harness.memoryRecords.search("blues")).toHaveLength(1);
    expect(harness.memoryRecords.search("jazz")).toHaveLength(0);
    expectApiError(await harness.json("PATCH", `${MEMORIES}/${id}`, {}), 400, "validation_failed");
    expectApiError(
      await harness.json("PATCH", `${MEMORIES}/${id}`, { reviewStatus: "confirmed" }),
      400,
      "validation_failed",
    );
    expectApiError(
      await harness.json("PATCH", `${MEMORIES}/${id}`, { content: "ab" }),
      400,
      "validation_failed",
    );
    expectApiError(
      await harness.json("PATCH", `${MEMORIES}/${id}`, { content: "x".repeat(1001) }),
      400,
      "validation_failed",
    );
    expectApiError(
      await harness.json("PATCH", `${MEMORIES}/${id}`, { content: "I like blues" }),
      400,
      "validation_failed",
    );
    expectApiError(
      await harness.json("PATCH", `${MEMORIES}/${id}`, {
        content: "key sk-test-0123456789abcdefABCDEF0123456789",
      }),
      400,
      "memory_content_refused",
    );
  });

  it("normalizes before validating: a valid text with many inner spaces is accepted", async () => {
    const harness = await startHarness();
    const id = seed(harness, "I like jazz");
    const spaced = `I${" ".repeat(1500)}like${" ".repeat(1500)}blues`;
    const edited = await harness.json("PATCH", `${MEMORIES}/${id}`, { content: spaced });
    expect(edited.status).toBe(200);
    expect((edited.body as { content: string }).content).toBe("I like blues");
  });

  it("refuses a duplicate edit with 409", async () => {
    const harness = await startHarness();
    const id = seed(harness, "I like jazz");
    seed(harness, "I like blues");
    expectApiError(
      await harness.json("PATCH", `${MEMORIES}/${id}`, { content: "i like BLUES!" }),
      409,
      "memory_duplicate",
    );
  });

  it("deletes a memory and then it is gone from get, list and search", async () => {
    const harness = await startHarness();
    const id = seed(harness, "I like quince");
    expect(harness.memoryRecords.search("quince")).toHaveLength(1);
    expect((await harness.json("DELETE", `${MEMORIES}/${id}`)).body).toEqual({
      outcome: "deleted",
    });
    expectApiError(await harness.json("GET", `${MEMORIES}/${id}`), 404, "memory_record_not_found");
    expect(harness.memoryRecords.search("quince")).toEqual([]);
    expect(((await harness.json("GET", MEMORIES)).body as { items: unknown[] }).items).toEqual([]);
    expectApiError(
      await harness.json("DELETE", `${MEMORIES}/${id}`),
      404,
      "memory_record_not_found",
    );
  });

  it("answers 404 for unknown ids and 400 for malformed ones, without echoing them", async () => {
    const harness = await startHarness();
    for (const [method, path] of [
      ["GET", `${MEMORIES}/mem_nope`],
      ["PATCH", `${MEMORIES}/mem_nope`],
      ["POST", `${MEMORIES}/mem_nope/confirm`],
      ["POST", `${MEMORIES}/mem_nope/reject`],
      ["DELETE", `${MEMORIES}/mem_nope`],
    ] as const) {
      const response = await harness.json(
        method,
        path,
        method === "PATCH" ? { content: "some text" } : undefined,
      );
      expect(response.status).toBe(404);
      expect(response.text).not.toContain("mem_nope");
    }
    expectApiError(await harness.json("GET", `${MEMORIES}/bad..id`), 400, "validation_failed");
  });

  it("never echoes memory text in errors, logs or other responses", async () => {
    const harness = await startHarness();
    const id = seed(harness, `I like ${SECRET_TEXT}`);
    const responses = [
      await harness.json("POST", `${MEMORIES}/${id}/confirm`),
      await harness.json("PATCH", `${MEMORIES}/${id}`, { content: `x ${SECRET_TEXT}`.repeat(200) }),
      await harness.json("PATCH", `${MEMORIES}/${id}`, { extra: SECRET_TEXT }),
      await harness.json("GET", `${MEMORIES}?status=${SECRET_TEXT}`),
    ];
    for (const response of responses) expect(response.text).not.toContain(SECRET_TEXT);
    expect(harness.logs.join("\n")).not.toContain(SECRET_TEXT);
  });

  it("covers every memory record error code with a fixed message", () => {
    for (const code of MEMORY_RECORD_ERROR_CODES) {
      expect(MEMORY_RECORD_ERROR_MAPPING[code].message.length).toBeGreaterThan(0);
    }
  });

  it("refuses a foreign Origin like every other write route", async () => {
    const harness = await startHarness();
    const id = seed(harness, "I like jazz", true);
    const response = await harness.request("POST", `${MEMORIES}/${id}/confirm`, {
      headers: { origin: "http://evil.example" },
    });
    expectApiError(response, 403, "forbidden");
    expect(harness.memoryRecords.get(id).reviewStatus).toBe("pending_review");
  });

  it("refuses a foreign Origin on delete and on a forced reindex", async () => {
    const harness = await startHarness();
    const id = seed(harness, "I like jazz", true);
    const del = await harness.request("DELETE", `${MEMORIES}/${id}`, {
      headers: { origin: "http://evil.example" },
    });
    expectApiError(del, 403, "forbidden");
    expect(harness.memoryRecords.get(id).content).toBe("I like jazz");
    const reindex = await harness.request("POST", "/api/v1/memory/reindex?force=true", {
      headers: { origin: "http://evil.example" },
    });
    expectApiError(reindex, 403, "forbidden");
  });
});
