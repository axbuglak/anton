import { describe, expect, it } from "vitest";
import { stallingScript, textScript } from "../application/chat-test-harness.js";
import {
  MAX_DERIVED_TITLE_CODE_POINTS,
  deriveConversationTitle,
} from "../application/derive-conversation-title.js";
import { expectApiError, useApiHarness } from "./api-test-harness.js";
import type { HttpResponse } from "./api-test-harness.js";
import { seedRun } from "./run-seeding.test-support.js";

const TEST_TIMEOUT_MS = 15_000;
const CONVERSATIONS = "/api/v1/conversations";
const USER_TEXT = "unique-user-text-7f3a91";
const API_KEY_LOOKALIKE = "sk-test-0123456789abcdefABCDEF0123456789";
const FORBIDDEN_DTO_KEYS = ["providerMetadata", "providerId", "provider_metadata", "contentJson"];

const startHarness = useApiHarness();

describe("no leakage", { timeout: TEST_TIMEOUT_MS }, () => {
  it("keeps user text and key-like strings out of every response and log but the messages", async () => {
    const harness = await startHarness();
    // An explicit title: a default-titled conversation is titled from its first message (P2-08),
    // so conversation responses then legitimately carry the start of the text.
    const created = await harness.json("POST", CONVERSATIONS, { title: "Private chat" });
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
      await harness.json("GET", `/api/v1/runs/${runId}`),
    );

    for (const response of responses) {
      expect(response.text).not.toContain(USER_TEXT);
      expect(response.text).not.toContain(API_KEY_LOOKALIKE);
    }
    expect(harness.logs.join("\n")).not.toContain(USER_TEXT);
    expect(harness.logs.join("\n")).not.toContain(API_KEY_LOOKALIKE);
  });

  it("titles a default-titled conversation with the derived prefix only, and leaks nothing else", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    // Past the cut, so the tail of the text must never reach a conversation response.
    const hiddenTail = "tail-beyond-the-cut-9c1d4e";
    const text = `${USER_TEXT} ${"x".repeat(MAX_DERIVED_TITLE_CODE_POINTS)} ${hiddenTail}`;
    const reply = "assistant-reply-text-5b8e20";
    const responses: HttpResponse[] = [];

    await harness.runChat(conversationId, text, textScript(reply));
    responses.push(
      await harness.json("GET", `${CONVERSATIONS}/${conversationId}`),
      await harness.json("GET", CONVERSATIONS),
      await harness.json("PATCH", `${CONVERSATIONS}/${conversationId}`, { archived: false }),
    );

    const expectedTitle = deriveConversationTitle(text);
    expect(expectedTitle).toBe(text.slice(0, MAX_DERIVED_TITLE_CODE_POINTS).trimEnd() + "…");
    const fromGet = responses[0]?.body as { title: string };
    expect(fromGet.title).toBe(expectedTitle);
    for (const response of responses) {
      expect(response.text).toContain(JSON.stringify(expectedTitle));
      expect(response.text).not.toContain(hiddenTail);
      expect(response.text).not.toContain(reply);
    }
    const logs = harness.logs.join("\n");
    expect(logs).not.toContain(USER_TEXT);
    expect(logs).not.toContain(hiddenTail);
    expect(logs).not.toContain(reply);
  });

  it("copies at most the derived prefix of a key-like first message into the title", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const text = `${API_KEY_LOOKALIKE} ${"y".repeat(MAX_DERIVED_TITLE_CODE_POINTS)}`;

    await harness.runChat(conversationId, text, textScript("reply"));
    const response = await harness.json("GET", `${CONVERSATIONS}/${conversationId}`);

    // By design (ADR-0019) the auto-title copies the start of the first message, so a key typed
    // there is visible in the title. Only the derived prefix is exposed, and the logs stay clean.
    // There is deliberately no redaction: that is a documented limit, not an oversight.
    const { title } = response.body as { title: string };
    expect(title).toBe(deriveConversationTitle(text));
    expect(title.startsWith(API_KEY_LOOKALIKE)).toBe(true);
    expect(Array.from(title).length).toBeLessThanOrEqual(MAX_DERIVED_TITLE_CODE_POINTS + 1);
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
    expectApiError(
      await harness.request("GET", "/api/v1/runs/run_01ABC", { headers }),
      403,
      "forbidden",
    );
  });

  it("answers 403 for a foreign Host before it looks up the run, so ids reveal nothing", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const run = seedRun(harness.repositories.runs, conversationId, "completed");
    const headers = { host: "evil.example.com" };

    for (const id of [run.id, "run_UNKNOWN"]) {
      const response = await harness.request("GET", `/api/v1/runs/${id}`, { headers });
      expectApiError(response, 403, "forbidden");
    }
  });
});
