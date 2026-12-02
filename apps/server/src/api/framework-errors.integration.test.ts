import { describe, expect, it } from "vitest";
import { expectApiError, useApiHarness } from "./api-test-harness.js";
import type { HttpResponse } from "./api-test-harness.js";

const TEST_TIMEOUT_MS = 15_000;
const CONVERSATIONS = "/api/v1/conversations";
const REQUEST_ID_PATTERN = /^req_[0-9A-HJKMNP-TV-Z]{26}$/;
const HEADER_BYTES_OVER_NODE_LIMIT = 20_000;
const LONG_ID_LENGTH = 300;
// Longer than the 100 character Fastify default, still inside the configured router limit.
const ID_LENGTH_INSIDE_ROUTER_LIMIT = 120;
const MARKER = "SECRETPATHMARKER";

const startHarness = useApiHarness();

/** The body is the standard shape, the request ID is in the body and the header, nothing echoes. */
function expectStandardBody(response: HttpResponse, forbiddenText: readonly string[]): void {
  const body = response.body as { error: { requestId: string } };
  expect(body.error.requestId).toMatch(REQUEST_ID_PATTERN);
  expect(response.headers["x-request-id"]).toBe(body.error.requestId);
  expect(Object.keys(body)).toEqual(["error"]);
  for (const text of forbiddenText) {
    expect(response.text).not.toContain(text);
  }
}

describe("Fastify framework errors", { timeout: TEST_TIMEOUT_MS }, () => {
  it("answers a malformed percent-escape with 400 bad_request and no path text", async () => {
    const harness = await startHarness();

    const response = await harness.request("GET", `${CONVERSATIONS}/${MARKER}%zz`);

    expectApiError(response, 400, "bad_request");
    expectStandardBody(response, [MARKER, "%zz", "Bad Request"]);
  });

  it("answers a path parameter beyond the router limit with 414 uri_too_long", async () => {
    const harness = await startHarness();
    const id = `conv_${MARKER}${"a".repeat(LONG_ID_LENGTH)}`;

    const response = await harness.request("GET", `${CONVERSATIONS}/${id}`);

    expectApiError(response, 414, "uri_too_long");
    expectStandardBody(response, [MARKER, "conv_"]);
  });

  it("lets an id up to the router limit reach validation, which answers 400", async () => {
    const harness = await startHarness();
    const id = `conv_${"a".repeat(ID_LENGTH_INSIDE_ROUTER_LIMIT - "conv_".length)}`;

    const response = await harness.request("GET", `${CONVERSATIONS}/${id}`);

    expectApiError(response, 400, "validation_failed");
  });

  it("answers oversized headers with 431 in the standard shape", async () => {
    const harness = await startHarness();

    const response = await harness.request("GET", CONVERSATIONS, {
      headers: { "x-padding": `${MARKER}${"a".repeat(HEADER_BYTES_OVER_NODE_LIMIT)}` },
    });

    expectApiError(response, 431, "request_error");
    expectStandardBody(response, [MARKER, "Exceeded"]);
  });

  it("answers a malformed request line with 400 in the standard shape", async () => {
    const harness = await startHarness();

    const response = await harness.rawExchange(`GET /${MARKER} HTTP/9.9\r\nHost: x\r\n\r\n`);

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: "bad_request" } });
    expect(response.text).not.toContain(MARKER);
    expect(response.text).not.toContain("Client Error");
  });
});
