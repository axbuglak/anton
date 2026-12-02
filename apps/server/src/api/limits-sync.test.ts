import { MAX_TITLE_LENGTH } from "@anton/domain";
import { MAX_REQUEST_TITLE_LENGTH, MAX_SEND_TEXT_LENGTH } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { MAX_USER_TEXT_LENGTH } from "../application/chat-limits.js";

// Shared cannot import domain or server values, so the duplicated limits are pinned here.
describe("request limits stay in sync with the domain", () => {
  it("send text limit equals the use case limit", () => {
    expect(MAX_SEND_TEXT_LENGTH).toBe(MAX_USER_TEXT_LENGTH);
  });

  it("title limit equals the domain title limit", () => {
    expect(MAX_REQUEST_TITLE_LENGTH).toBe(MAX_TITLE_LENGTH);
  });
});
