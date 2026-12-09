import { conversationDtoSchema, pageSchema } from "@anton/shared";
import type { ConversationDto } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { expectApiError, useApiHarness } from "./api-test-harness.js";
import type { ApiHarness, HttpResponse } from "./api-test-harness.js";

const TEST_TIMEOUT_MS = 15_000;
const CONVERSATIONS = "/api/v1/conversations";
const conversationPageSchema = pageSchema(conversationDtoSchema);

const startHarness = useApiHarness();

function parseConversation(response: HttpResponse): ConversationDto {
  return conversationDtoSchema.parse(response.body);
}

async function create(harness: ApiHarness, title?: string): Promise<ConversationDto> {
  const response = await harness.json("POST", CONVERSATIONS, title === undefined ? {} : { title });
  expect(response.status).toBe(201);
  return parseConversation(response);
}

describe("conversation CRUD over HTTP", { timeout: TEST_TIMEOUT_MS }, () => {
  it("creates with a default title, a Location header and no active run", async () => {
    const harness = await startHarness();
    const response = await harness.request("POST", CONVERSATIONS);

    expect(response.status).toBe(201);
    const conversation = parseConversation(response);
    expect(conversation.title).toBe("New conversation");
    expect(conversation.archivedAt).toBeNull();
    expect(conversation.activeRunId).toBeNull();
    expect(response.headers["location"]).toBe(`${CONVERSATIONS}/${conversation.id}`);
  });

  it("creates with a trimmed custom title and reads it back", async () => {
    const harness = await startHarness();
    const created = await create(harness, "  Trip plan  ");
    expect(created.title).toBe("Trip plan");

    const fetched = await harness.json("GET", `${CONVERSATIONS}/${created.id}`);
    expect(fetched.status).toBe(200);
    expect(parseConversation(fetched)).toEqual(created);
  });

  it("answers 400 invalid_title for a blank title", async () => {
    const harness = await startHarness();
    const response = await harness.json("POST", CONVERSATIONS, { title: "   " });
    expectApiError(response, 400, "invalid_title");
  });

  it("renames, archives, unarchives and archives again idempotently", async () => {
    const harness = await startHarness();
    const { id } = await create(harness);
    const path = `${CONVERSATIONS}/${id}`;

    const renamed = await harness.json("PATCH", path, { title: " Renamed " });
    expect(renamed.status).toBe(200);
    expect(parseConversation(renamed).title).toBe("Renamed");

    const archived = parseConversation(await harness.json("PATCH", path, { archived: true }));
    expect(archived.archivedAt).not.toBeNull();

    const archivedAgain = parseConversation(await harness.json("PATCH", path, { archived: true }));
    expect(archivedAgain.archivedAt).toBe(archived.archivedAt);

    const listed = conversationPageSchema.parse((await harness.json("GET", CONVERSATIONS)).body);
    expect(listed.items.map((item) => item.id)).not.toContain(id);
    expect(parseConversation(await harness.json("GET", path)).archivedAt).not.toBeNull();

    const restored = parseConversation(await harness.json("PATCH", path, { archived: false }));
    expect(restored.archivedAt).toBeNull();
    expect(restored.title).toBe("Renamed");
  });

  it("applies title and archived from one patch", async () => {
    const harness = await startHarness();
    const { id } = await create(harness);
    const patched = parseConversation(
      await harness.json("PATCH", `${CONVERSATIONS}/${id}`, { title: "Both", archived: true }),
    );
    expect(patched.title).toBe("Both");
    expect(patched.archivedAt).not.toBeNull();
  });

  it("applies neither field when the second statement fails", async () => {
    const harness = await startHarness();
    const { id } = await create(harness, "Before");
    await harness.restart((database) => {
      database.exec(
        `CREATE TRIGGER fail_archive BEFORE UPDATE OF archived_at ON conversations
         BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
      );
    });

    const response = await harness.json("PATCH", `${CONVERSATIONS}/${id}`, {
      title: "After",
      archived: true,
    });

    expectApiError(response, 500, "internal_error");
    const read = parseConversation(await harness.json("GET", `${CONVERSATIONS}/${id}`));
    expect(read.title).toBe("Before");
    expect(read.archivedAt).toBeNull();
  });

  it("sets, reads back and resets the retrieval switch, and lists it", async () => {
    const harness = await startHarness();
    const { id } = await create(harness);
    const path = `${CONVERSATIONS}/${id}`;
    expect((await create(harness)).retrievalEnabled).toBeNull();

    const off = parseConversation(await harness.json("PATCH", path, { retrievalEnabled: false }));
    expect(off.retrievalEnabled).toBe(false);
    expect(parseConversation(await harness.json("GET", path)).retrievalEnabled).toBe(false);
    const on = parseConversation(
      await harness.json("PATCH", path, { retrievalEnabled: true, title: "Both" }),
    );
    expect(on).toMatchObject({ retrievalEnabled: true, title: "Both" });
    const reset = parseConversation(await harness.json("PATCH", path, { retrievalEnabled: null }));
    expect(reset.retrievalEnabled).toBeNull();
    const listed = conversationPageSchema.parse((await harness.json("GET", CONVERSATIONS)).body);
    expect(listed.items.find((item) => item.id === id)?.retrievalEnabled).toBeNull();
  });

  it("cannot be switched from the message route or by an unknown key", async () => {
    const harness = await startHarness();
    const { id } = await create(harness);

    expectApiError(
      await harness.json("PATCH", `${CONVERSATIONS}/${id}`, { retrievalEnabled: "yes" }),
      400,
      "validation_failed",
    );
    expectApiError(
      await harness.json("POST", `${CONVERSATIONS}/${id}/messages`, {
        text: "hi",
        retrievalEnabled: false,
      }),
      400,
      "validation_failed",
    );
  });

  it("rejects an empty patch, an unknown key and a null body with 400 validation_failed", async () => {
    const harness = await startHarness();
    const { id } = await create(harness);
    const path = `${CONVERSATIONS}/${id}`;

    for (const body of [
      {},
      { unknown: 1 },
      { title: "x", extra: true },
      { archived: "yes" },
      null,
    ]) {
      expectApiError(await harness.json("PATCH", path, body), 400, "validation_failed");
    }
    expectApiError(
      await harness.json("POST", CONVERSATIONS, { title: "x", extra: true }),
      400,
      "validation_failed",
    );
    expectApiError(await harness.json("POST", CONVERSATIONS, null), 400, "validation_failed");
  });

  it("answers 404 for an unknown conversation and 400 for a malformed id", async () => {
    const harness = await startHarness();
    expectApiError(
      await harness.json("GET", `${CONVERSATIONS}/conv_UNKNOWN`),
      404,
      "conversation_not_found",
    );
    expectApiError(
      await harness.json("PATCH", `${CONVERSATIONS}/conv_UNKNOWN`, { title: "x" }),
      404,
      "conversation_not_found",
    );
    for (const id of ["bad", "run_01ABC", "conv_", "conv_%0Aevil", `conv_${"A".repeat(65)}`]) {
      expectApiError(await harness.json("GET", `${CONVERSATIONS}/${id}`), 400, "validation_failed");
      expectApiError(
        await harness.json("PATCH", `${CONVERSATIONS}/${id}`, { title: "x" }),
        400,
        "validation_failed",
      );
    }
  });

  // The router matches `/conversations/` to the `:id` route with an empty id, which the id schema
  // rejects. Documented, not designed: no route serves the collection under a trailing slash.
  it("answers a trailing slash on the collection with 400 validation_failed", async () => {
    const harness = await startHarness();
    for (const method of ["GET", "PATCH"]) {
      const response = await harness.json(
        method,
        `${CONVERSATIONS}/`,
        method === "PATCH" ? { title: "x" } : undefined,
      );
      expectApiError(response, 400, "validation_failed");
    }
    expectApiError(await harness.json("POST", `${CONVERSATIONS}/`, {}), 404, "not_found");
  });

  it("answers HEAD with the JSON 404 instead of a GET twin", async () => {
    const harness = await startHarness();
    const { id } = await create(harness);
    for (const path of [
      CONVERSATIONS,
      `${CONVERSATIONS}/${id}`,
      `${CONVERSATIONS}/${id}/messages`,
    ]) {
      const response = await harness.json("HEAD", path);
      expect(response.status).toBe(404);
      expect(response.headers["content-type"]).toContain("application/json");
    }
  });
});

describe("conversation list pagination over HTTP", { timeout: TEST_TIMEOUT_MS }, () => {
  it("walks three pages without gaps or duplicates", async () => {
    const harness = await startHarness();
    const createdIds: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      createdIds.push((await create(harness, `Conversation ${String(index)}`)).id);
    }

    const walked: string[] = [];
    const pageSizes: number[] = [];
    let cursor: string | null = null;
    do {
      const query: string =
        cursor === null ? "limit=2" : `limit=2&cursor=${encodeURIComponent(cursor)}`;
      const page = conversationPageSchema.parse(
        (await harness.json("GET", `${CONVERSATIONS}?${query}`)).body,
      );
      pageSizes.push(page.items.length);
      walked.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
    } while (cursor !== null);

    expect(pageSizes).toEqual([2, 2, 1]);
    expect(new Set(walked).size).toBe(5);
    expect([...walked].sort()).toEqual([...createdIds].sort());
  });

  it("rejects a bad cursor and bad limits with 400", async () => {
    const harness = await startHarness();
    expectApiError(
      await harness.json("GET", `${CONVERSATIONS}?cursor=not-a-cursor`),
      400,
      "invalid_cursor",
    );
    for (const limit of ["0", "201", "abc", "-1", "1.5", "1000"]) {
      expectApiError(
        await harness.json("GET", `${CONVERSATIONS}?limit=${limit}`),
        400,
        "validation_failed",
      );
    }
    expectApiError(
      await harness.json("GET", `${CONVERSATIONS}?unknown=1`),
      400,
      "validation_failed",
    );
  });

  it("accepts the largest limit", async () => {
    const harness = await startHarness();
    const response = await harness.json("GET", `${CONVERSATIONS}?limit=200`);
    expect(response.status).toBe(200);
    expect(conversationPageSchema.parse(response.body).items).toEqual([]);
  });
});
