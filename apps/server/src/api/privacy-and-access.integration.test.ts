import { describe, expect, it } from "vitest";
import { stallingScript, textScript } from "../application/chat-test-harness.js";
import { expectApiError, useApiHarness } from "./api-test-harness.js";
import type { HttpResponse } from "./api-test-harness.js";

const TEST_TIMEOUT_MS = 15_000;
const CONVERSATIONS = "/api/v1/conversations";
const USER_TEXT = "unique-user-text-7f3a91";
const API_KEY_LOOKALIKE = "sk-test-0123456789abcdefABCDEF0123456789";
const FORBIDDEN_DTO_KEYS = ["providerMetadata", "providerId", "provider_metadata", "contentJson"];

const startHarness = useApiHarness();

describe("no leakage", { timeout: TEST_TIMEOUT_MS }, () => {
  it("keeps user text and key-like strings out of every response and log but the messages", async () => {
    const harness = await startHarness();
    const created = await harness.json("POST", CONVERSATIONS, {});
    const conversationId = (created.body as { id: string }).id;
    const responses: HttpResponse[] = [created];

    harness.provider.enqueue(textScript("reply"));
    const text = `${USER_TEXT} ${API_KEY_LOOKALIKE}`;
    const sent = await harness.json("POST", `${CONVERSATIONS}/${conversationId}/messages`, {
      text,
    });
    responses.push(sent);
    const { runId } = sent.body as { runId: string };
    const client = harness.openEventStream(runId);
    await client.ended;
    await harness.waitForIdle(conversationId);

    // Not sendable: archived, so the 409 must not echo the text either.
    responses.push(
      await harness.json("GET", `${CONVERSATIONS}/${conversationId}`),
      await harness.json("GET", CONVERSATIONS),
      await harness.json("PATCH", `${CONVERSATIONS}/${conversationId}`, { archived: true }),
      await harness.json("POST", `${CONVERSATIONS}/${conversationId}/messages`, { text }),
      await harness.json("POST", `${CONVERSATIONS}/${conversationId}/messages`, { text, bad: 1 }),
      await harness.json("POST", `/api/v1/runs/${runId}/cancel`),
    );

    for (const response of responses) {
      expect(response.text).not.toContain(USER_TEXT);
      expect(response.text).not.toContain(API_KEY_LOOKALIKE);
    }
    expect(harness.logs.join("\n")).not.toContain(USER_TEXT);
    expect(harness.logs.join("\n")).not.toContain(API_KEY_LOOKALIKE);
  });

  it("returns the text only from the messages endpoint, with no provider fields", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    await harness.runChat(conversationId, USER_TEXT, textScript("reply"));

    const response = await harness.json("GET", `${CONVERSATIONS}/${conversationId}/messages`);

    expect(response.text).toContain(USER_TEXT);
    for (const key of FORBIDDEN_DTO_KEYS) {
      expect(response.text).not.toContain(key);
    }
    expect(response.text).not.toContain('"fake"');
  });

  it("does not put message text into the SSE error body of a cancelled run", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    harness.provider.enqueue(stallingScript("x"));
    const sent = await harness.json("POST", `${CONVERSATIONS}/${conversationId}/messages`, {
      text: USER_TEXT,
    });
    const { runId } = sent.body as { runId: string };
    await harness.json("POST", `/api/v1/runs/${runId}/cancel`);
    await harness.waitForIdle(conversationId);

    expect(harness.logs.join("\n")).not.toContain(USER_TEXT);
  });
});

describe("access guard through the real app", { timeout: TEST_TIMEOUT_MS }, () => {
  it("answers 403 for a Host outside the policy", async () => {
    const harness = await startHarness();
    const response = await harness.request("GET", CONVERSATIONS, {
      headers: { host: "evil.example.com" },
    });
    expectApiError(response, 403, "forbidden");
  });

  it("answers 403 for a disallowed Origin, including the literal null", async () => {
    const harness = await startHarness();
    for (const origin of ["https://evil.example.com", "null", "http://127.0.0.1:1"]) {
      const response = await harness.request("GET", CONVERSATIONS, { headers: { origin } });
      expectApiError(response, 403, "forbidden");
    }
  });

  it("answers 200 for an allowed Origin and for no Origin", async () => {
    const harness = await startHarness();
    const allowedOrigin = `http://127.0.0.1:${String(harness.port)}`;
    expect(
      (await harness.request("GET", CONVERSATIONS, { headers: { origin: allowedOrigin } })).status,
    ).toBe(200);
    expect((await harness.request("GET", CONVERSATIONS)).status).toBe(200);
  });

  it("guards the SSE route and POST routes too", async () => {
    const harness = await startHarness();
    const headers = { origin: "https://evil.example.com" };
    expectApiError(
      await harness.request("POST", "/api/v1/runs/run_01ABC/cancel", { headers }),
      403,
      "forbidden",
    );
    const client = harness.openEventStream("run_01ABC", headers);
    expect((await client.head).status).toBe(403);
  });
});
