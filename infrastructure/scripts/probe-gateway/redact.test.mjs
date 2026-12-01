import { describe, expect, it } from "vitest";
import { createRedactor, describeRequestHeaders, shortenLongStrings } from "./redact.mjs";

const KEY = "sk-test-0123456789abcdef-SECRET";

describe("createRedactor", () => {
  const redactor = createRedactor([KEY]);

  it("removes the key in the spellings a gateway can echo back", () => {
    const spellings = [
      KEY,
      encodeURIComponent(KEY),
      Buffer.from(KEY).toString("base64"),
      Buffer.from(KEY).toString("base64url"),
      JSON.stringify(KEY).slice(1, -1),
    ];

    for (const spelling of spellings) {
      expect(redactor.text(`error for ${spelling} end`)).not.toContain(spelling);
    }
  });

  it("removes bearer tokens, JWTs, emails and long opaque tokens", () => {
    const text = [
      "Authorization: Bearer abc.def-ghi",
      "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
      "owner jane.doe@example.com",
      "id 9f8e7d6c5b4a39281706f5e4d3c2b1a0ffee",
    ].join("\n");

    const redacted = redactor.text(text);

    expect(redacted).not.toContain("abc.def-ghi");
    expect(redacted).not.toContain("eyJhbGci");
    expect(redacted).not.toContain("jane.doe@example.com");
    expect(redacted).not.toContain("9f8e7d6c5b4a39281706f5e4d3c2b1a0ffee");
  });

  it("keeps model names and ordinary words readable", () => {
    const text = "model claude-sonnet-4-5-20250929-extended-context-1m is available";

    expect(redactor.text(text)).toBe(text);
  });

  it("refuses to pass content that still holds the key", () => {
    expect(() => {
      redactor.assertClean(`oops ${KEY}`);
    }).toThrow(/survived redaction/);
    expect(() => {
      redactor.assertClean("clean");
    }).not.toThrow();
  });

  it("drops credential-bearing response headers and keeps the rest", () => {
    const headers = redactor.responseHeaders({
      "set-cookie": "session=abc",
      authorization: "Bearer x",
      "x-api-key": "k",
      "x-litellm-key-spend": "97.8",
      "retry-after": "2",
      "content-type": "application/json",
    });

    expect(headers).toEqual({ "retry-after": "2", "content-type": "application/json" });
  });

  it("ignores an empty secret instead of redacting every character", () => {
    expect(createRedactor([""]).text("plain text")).toBe("plain text");
  });
});

describe("describeRequestHeaders", () => {
  it("shows the auth scheme but never the credential", () => {
    const described = describeRequestHeaders(
      { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      createRedactor([KEY]),
    );

    expect(described).toEqual({
      authorization: "Bearer [REDACTED]",
      "content-type": "application/json",
    });
  });
});

describe("shortenLongStrings", () => {
  it("replaces long strings at any depth and keeps short ones", () => {
    const shortened = shortenLongStrings({
      note: "short",
      image: { data: "A".repeat(500) },
      list: ["B".repeat(300), "ok"],
    });

    expect(shortened).toEqual({
      note: "short",
      image: { data: "<500 characters omitted>" },
      list: ["<300 characters omitted>", "ok"],
    });
  });
});
