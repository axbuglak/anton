import { runDtoSchema, safeRunError } from "@anton/shared";
import type { RunDto } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { textScript } from "../application/chat-test-harness.js";
import { expectApiError, useApiHarness } from "./api-test-harness.js";
import type { ApiHarness } from "./api-test-harness.js";
import {
  SEEDED_MODEL_ID,
  SEEDED_PROVIDER_ID,
  SEEDED_USAGE,
  TRANSIENT_STATUSES_TO_SEED,
  seedRun,
} from "./run-seeding.test-support.js";

const TEST_TIMEOUT_MS = 15_000;
const RUNS = "/api/v1/runs";
const UNKNOWN_RUN_ID = "run_01HZX3Y0A1B2C3D4E5F6G7H8J9";
const USER_TEXT = "unique-user-text-2e6b40";
const REPLY_TEXT = "assistant-reply-text-91d7c3";

const startHarness = useApiHarness();

async function getRun(harness: ApiHarness, runId: string): Promise<RunDto> {
  const response = await harness.json("GET", `${RUNS}/${runId}`);
  expect(response.status).toBe(200);
  return runDtoSchema.parse(response.body);
}

describe("GET /api/v1/runs/:id", { timeout: TEST_TIMEOUT_MS }, () => {
  it("answers a completed run with finish reason and usage", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const run = seedRun(harness.repositories.runs, conversationId, "completed");

    const dto = await getRun(harness, run.id);

    expect(dto).toEqual({
      id: run.id,
      conversationId,
      status: "completed",
      startedAt: run.startedAt,
      updatedAt: run.updatedAt,
      completedAt: run.completedAt,
      error: null,
      finishReason: "length",
      usage: SEEDED_USAGE,
      userMessageId: null,
      assistantMessageId: null,
      sources: [],
    });
    expect(dto.completedAt).not.toBeNull();
  });

  it("answers a failed run with the fixed error text", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const run = seedRun(harness.repositories.runs, conversationId, "failed");

    const dto = await getRun(harness, run.id);

    expect(dto.status).toBe("failed");
    expect(dto.error).toEqual(safeRunError("unavailable", true));
    expect(dto.completedAt).not.toBeNull();
    expect(dto.usage).toBeNull();
  });

  it.each(["cancelled", "interrupted"] as const)("answers a %s run", async (status) => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const run = seedRun(harness.repositories.runs, conversationId, status);

    const dto = await getRun(harness, run.id);

    expect(dto).toMatchObject({ status, error: null, usage: null, finishReason: null });
    expect(dto.completedAt).not.toBeNull();
  });

  it.each(TRANSIENT_STATUSES_TO_SEED)(
    "answers a %s run without a completion time",
    async (status) => {
      const harness = await startHarness();
      const conversationId = await harness.createConversation();
      const run = seedRun(harness.repositories.runs, conversationId, status);

      const dto = await getRun(harness, run.id);

      expect(dto.status).toBe(status);
      expect(dto.completedAt).toBeNull();
      expect(dto.error).toBeNull();
    },
  );

  it("reports a run driven by a real send as completed after it settles", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();

    const { runId } = await harness.runChat(conversationId, USER_TEXT, textScript(REPLY_TEXT));
    const dto = await getRun(harness, runId);

    expect(dto).toMatchObject({ id: runId, conversationId, status: "completed" });
    expect(dto.usage).toEqual({ inputTokens: 3, outputTokens: 2 });
    expect(dto.finishReason).toBe("stop");
    expect(dto.userMessageId).not.toBeNull();
    expect(dto.assistantMessageId).not.toBeNull();
  });

  it("answers 404 run_not_found with fixed text for an unknown run", async () => {
    const harness = await startHarness();

    const response = await harness.json("GET", `${RUNS}/${UNKNOWN_RUN_ID}`);

    expectApiError(response, 404, "run_not_found");
    expect(response.text).toContain("Run not found.");
    expect(response.text).not.toContain(UNKNOWN_RUN_ID);
  });

  it("answers 400 validation_failed for a malformed id", async () => {
    const harness = await startHarness();
    for (const id of ["bad", "conv_01HZX3Y0A1B2C3D4E5F6G7H8J9", "run_", "run_a-b", "RUN_ABC"]) {
      const response = await harness.json("GET", `${RUNS}/${id}`);
      expectApiError(response, 400, "validation_failed");
      expect(response.text).not.toContain(id);
    }
  });

  it("answers HEAD with the JSON 404 instead of a GET twin", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const run = seedRun(harness.repositories.runs, conversationId, "completed");

    const response = await harness.json("HEAD", `${RUNS}/${run.id}`);

    expect(response.status).toBe(404);
    expect(response.headers["content-type"]).toContain("application/json");
  });

  it("works without a model provider, and does not touch the event bus", async () => {
    const harness = await startHarness({ withModel: false });
    const conversationId = await harness.createConversation();
    const run = seedRun(harness.repositories.runs, conversationId, "interrupted");

    const dto = await getRun(harness, run.id);

    expect(dto.status).toBe("interrupted");
    expect(harness.subscribeCalls).toBe(0);
  });

  it("returns the same strict body on every read", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const run = seedRun(harness.repositories.runs, conversationId, "failed");

    const first = await harness.json("GET", `${RUNS}/${run.id}`);
    const second = await harness.json("GET", `${RUNS}/${run.id}`);

    expect(runDtoSchema.parse(first.body)).toEqual(runDtoSchema.parse(second.body));
    expect(first.headers["content-type"]).toContain("application/json");
    expect(first.headers["x-request-id"]).toEqual(expect.any(String));
  });

  it("exposes no prompt, message body, provider id, model id or transition list", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const seeded = seedRun(harness.repositories.runs, conversationId, "completed");
    const { runId } = await harness.runChat(conversationId, USER_TEXT, textScript(REPLY_TEXT));

    const responses = [
      await harness.json("GET", `${RUNS}/${seeded.id}`),
      await harness.json("GET", `${RUNS}/${runId}`),
      await harness.json("GET", `${RUNS}/${UNKNOWN_RUN_ID}`),
    ];

    for (const response of responses) {
      for (const secret of [USER_TEXT, REPLY_TEXT, SEEDED_PROVIDER_ID, SEEDED_MODEL_ID]) {
        expect(response.text).not.toContain(secret);
      }
      for (const key of ["providerId", "modelId", "transitions", "reason", "providerMetadata"]) {
        expect(response.text).not.toContain(key);
      }
    }
    const logs = harness.logs.join("\n");
    for (const secret of [USER_TEXT, REPLY_TEXT, SEEDED_PROVIDER_ID, SEEDED_MODEL_ID]) {
      expect(logs).not.toContain(secret);
    }
  });
});

describe("GET /api/v1/runs/:id access policy", { timeout: TEST_TIMEOUT_MS }, () => {
  it("answers 403 for a Host outside the policy and for a disallowed Origin", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const run = seedRun(harness.repositories.runs, conversationId, "completed");
    const path = `${RUNS}/${run.id}`;

    expectApiError(
      await harness.request("GET", path, { headers: { host: "evil.example.com" } }),
      403,
      "forbidden",
    );
    for (const origin of ["https://evil.example.com", "null"]) {
      expectApiError(await harness.request("GET", path, { headers: { origin } }), 403, "forbidden");
    }
  });

  it("answers 200 for an allowed Origin and for no Origin", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const run = seedRun(harness.repositories.runs, conversationId, "completed");
    const path = `${RUNS}/${run.id}`;
    const allowedOrigin = `http://127.0.0.1:${String(harness.port)}`;

    expect(
      (await harness.request("GET", path, { headers: { origin: allowedOrigin } })).status,
    ).toBe(200);
    expect((await harness.request("GET", path)).status).toBe(200);
  });
});

describe("GET /api/v1/runs/:id sources", { timeout: TEST_TIMEOUT_MS }, () => {
  it("lists the recorded sources as ids and hashes, read-only", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const run = seedRun(harness.repositories.runs, conversationId, "completed");
    const hash = "a".repeat(64);
    harness.repositories.runs.recordSources(run.id, [
      { sourceType: "note", sourceRef: "Home/boiler.md", chunkId: "chk_abc", contentHash: hash },
      { sourceType: "memory", sourceRef: "mem_01ABC", chunkId: null, contentHash: null },
    ]);

    const dto = await getRun(harness, run.id);

    expect(dto.sources).toEqual([
      { type: "note", ref: "Home/boiler.md", chunkId: "chk_abc", contentHash: hash },
      { type: "memory", ref: "mem_01ABC", chunkId: null, contentHash: null },
    ]);
    expectApiError(
      await harness.json("PATCH", `${RUNS}/${run.id}`, { sources: [] }),
      404,
      "not_found",
    );
  });

  it("is an empty list for a run without retrieval", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const run = seedRun(harness.repositories.runs, conversationId, "completed");

    expect((await getRun(harness, run.id)).sources).toEqual([]);
  });
});
