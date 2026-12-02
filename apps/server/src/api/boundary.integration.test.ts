import { describe, expect, it } from "vitest";
import { textScript } from "../application/chat-test-harness.js";
import { expectApiError, useApiHarness } from "./api-test-harness.js";

const TEST_TIMEOUT_MS = 15_000;
const CONVERSATIONS = "/api/v1/conversations";
const SECRET = "SECRET-marker-must-not-leak";
const MAX_TEXT = 32_000;
const OVER_BODY_LIMIT_BYTES = 262_144 + 1;
const JSON_CONTENT_TYPE = "application/json";

const startHarness = useApiHarness();

async function setup() {
  const harness = await startHarness();
  const path = `${CONVERSATIONS}/${await harness.createConversation()}/messages`;
  return { harness, path };
}

describe("title boundary validation", { timeout: TEST_TIMEOUT_MS }, () => {
  const emoji = "\u{1F600}";
  const titleLimit = 200;

  it("counts titles in trimmed UTF-16 units on create and rename", async () => {
    const harness = await startHarness();
    const atLimit = emoji.repeat(titleLimit / 2);
    const created = await harness.json("POST", CONVERSATIONS, { title: `${atLimit}\n` });
    expect(created.status).toBe(201);
    const { id } = created.body as { id: string };

    const over = emoji.repeat(titleLimit / 2 + 1);
    expectApiError(
      await harness.json("POST", CONVERSATIONS, { title: over }),
      400,
      "validation_failed",
    );
    expectApiError(
      await harness.json("PATCH", `${CONVERSATIONS}/${id}`, { title: over }),
      400,
      "validation_failed",
    );
  });
});

describe("send boundary validation", { timeout: TEST_TIMEOUT_MS }, () => {
  it("rejects empty and whitespace-only text with 400 invalid_text", async () => {
    const { harness, path } = await setup();
    for (const text of ["", "   ", "\n\t "]) {
      expectApiError(await harness.json("POST", path, { text }), 400, "invalid_text");
    }
  });

  it("rejects text over 32,000 characters with 400 validation_failed", async () => {
    const { harness, path } = await setup();
    const response = await harness.json("POST", path, { text: "a".repeat(MAX_TEXT + 1) });
    expectApiError(response, 400, "validation_failed");
    expect(response.text).not.toContain("aaaa");
  });

  it("accepts text of exactly 32,000 characters", async () => {
    const { harness, path } = await setup();
    harness.provider.enqueue(textScript("ok"));
    const response = await harness.json("POST", path, { text: "a".repeat(MAX_TEXT) });
    expect(response.status).toBe(202);
  });

  it("counts text in trimmed UTF-16 units, like the use case", async () => {
    const { harness, path } = await setup();
    const emoji = "\u{1F600}";
    harness.provider.enqueue(textScript("ok"));
    const atLimit = await harness.json("POST", path, { text: `${emoji.repeat(MAX_TEXT / 2)}\n` });
    expect(atLimit.status).toBe(202);
    await harness.waitForIdle(path.split("/")[4] ?? "");

    for (const text of [emoji.repeat(MAX_TEXT / 2 + 1), emoji.repeat(MAX_TEXT + 1)]) {
      expectApiError(await harness.json("POST", path, { text }), 400, "validation_failed");
    }
  });

  it("accepts a trailing newline after text of exactly 32,000 characters", async () => {
    const { harness, path } = await setup();
    harness.provider.enqueue(textScript("ok"));
    const response = await harness.json("POST", path, { text: `${"a".repeat(MAX_TEXT)}\n` });
    expect(response.status).toBe(202);
  });

  it("rejects an unknown key, a missing text and a non-string text with 400", async () => {
    const { harness, path } = await setup();
    for (const body of [
      { text: "hi", extra: 1 },
      {},
      { text: 5 },
      { text: null },
      [],
      "text",
      null,
    ]) {
      expectApiError(await harness.json("POST", path, body), 400, "validation_failed");
    }
  });

  it("rejects a missing body with 400 validation_failed", async () => {
    const { harness, path } = await setup();
    expectApiError(await harness.request("POST", path), 400, "validation_failed");
  });

  it("rejects an empty JSON body on send with 400 validation_failed, not bad_request", async () => {
    const { harness, path } = await setup();
    const response = await harness.request("POST", path, {
      rawBody: "",
      contentType: "application/json",
    });
    expectApiError(response, 400, "validation_failed");
  });

  it("rejects a non-JSON content type with 415", async () => {
    const { harness, path } = await setup();
    for (const contentType of ["application/x-www-form-urlencoded", "application/xml"]) {
      const response = await harness.request("POST", path, {
        rawBody: '{"text":"hi"}',
        contentType,
      });
      expectApiError(response, 415, "unsupported_media_type");
    }
  });

  // Fastify parses text/plain by default, so it is not a 415. The string is no object, so the
  // strict schema still refuses it and no run starts.
  it("never starts a run from a text/plain body", async () => {
    const { harness, path } = await setup();
    const response = await harness.request("POST", path, {
      rawBody: '{"text":"hi"}',
      contentType: "text/plain",
    });
    expectApiError(response, 400, "validation_failed");
  });

  it("rejects a body over 256 KiB with 413", async () => {
    const { harness, path } = await setup();
    const response = await harness.request("POST", path, {
      rawBody: JSON.stringify({ text: "a".repeat(OVER_BODY_LIMIT_BYTES) }),
      contentType: "application/json",
    });
    expectApiError(response, 413, "payload_too_large");
  });

  it("answers invalid JSON with a fixed message that never quotes the body", async () => {
    const { harness, path } = await setup();
    const response = await harness.request("POST", path, {
      rawBody: `{"text": "${SECRET}", oops`,
      contentType: "application/json",
    });
    expectApiError(response, 400, "bad_request");
    expect(response.text).not.toContain(SECRET);
    expect(harness.logs.join("\n")).not.toContain(SECRET);
  });

  it("echoes only plain paths and codes in validation fields", async () => {
    const { harness, path } = await setup();
    const response = await harness.json("POST", path, { [`${SECRET}\nkey`]: 1, text: "hi" });
    expectApiError(response, 400, "validation_failed");
    expect(response.text).not.toContain(SECRET);
    expect(harness.logs.join("\n")).not.toContain(SECRET);
  });
});

describe("JSON content type with an empty body", { timeout: TEST_TIMEOUT_MS }, () => {
  const emptyJson = { rawBody: "", contentType: JSON_CONTENT_TYPE } as const;

  it("lets create-conversation treat it as an empty object", async () => {
    const harness = await startHarness();
    const response = await harness.request("POST", CONVERSATIONS, emptyJson);
    expect(response.status).toBe(201);
  });

  it("lets cancel ignore it", async () => {
    const harness = await startHarness();
    const response = await harness.request("POST", "/api/v1/runs/run_01ABC/cancel", emptyJson);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ outcome: "not_active" });
  });

  it("is a 400 validation_failed where a body is required", async () => {
    const harness = await startHarness();
    const id = await harness.createConversation();
    expectApiError(
      await harness.request("PATCH", `${CONVERSATIONS}/${id}`, emptyJson),
      400,
      "validation_failed",
    );
  });

  it("still rejects a prototype-poisoning body as bad_request", async () => {
    const harness = await startHarness();
    const response = await harness.request("POST", CONVERSATIONS, {
      rawBody: '{"__proto__":{"polluted":true}}',
      contentType: JSON_CONTENT_TYPE,
    });
    expectApiError(response, 400, "bad_request");
  });

  it("still answers 415 for a form content type, which is what curl -d '' sends", async () => {
    const harness = await startHarness();
    const response = await harness.request("POST", CONVERSATIONS, {
      rawBody: "",
      contentType: "application/x-www-form-urlencoded",
    });
    expectApiError(response, 415, "unsupported_media_type");
  });
});
