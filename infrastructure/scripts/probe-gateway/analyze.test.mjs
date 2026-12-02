import { describe, expect, it } from "vitest";
import {
  assertSafeBaseUrl,
  classifyStatus,
  describeSse,
  extractModelIds,
  joinUrl,
  listModels,
  parseJson,
  pickSonnetModel,
  renderSummary,
  summarizeSse,
  truncate,
} from "./analyze.mjs";

describe("assertSafeBaseUrl", () => {
  it("accepts https", () => {
    expect(assertSafeBaseUrl("https://gateway.example.com/").hostname).toBe("gateway.example.com");
  });

  it("refuses to send a key over plain http to another host", () => {
    expect(() => assertSafeBaseUrl("http://gateway.example.com/")).toThrow(/plain HTTP/);
  });

  it("allows plain http to the local machine for mock servers", () => {
    expect(assertSafeBaseUrl("http://127.0.0.1:8080/").port).toBe("8080");
    expect(assertSafeBaseUrl("http://localhost:8080/").hostname).toBe("localhost");
  });

  it("rejects text that is not a URL without echoing it", () => {
    expect(() => assertSafeBaseUrl("not a url")).toThrow(/not a valid URL/);
    expect(() => assertSafeBaseUrl("secret-token-9 not a url")).not.toThrow(/secret-token-9/);
  });

  it.each([
    "https://user:pw-canary-3@gateway.example.com/",
    "https://pw-canary-3@gateway.example.com/",
    "https://gateway.example.com/?key=pw-canary-3",
    "https://gateway.example.com/#pw-canary-3",
  ])("rejects credentials, a query or a fragment with a fixed message: %s", (value) => {
    expect(() => assertSafeBaseUrl(value)).toThrow(/must not contain credentials/);
    expect(() => assertSafeBaseUrl(value)).not.toThrow(/pw-canary-3/);
  });
});

describe("joinUrl", () => {
  it("joins onto a base with or without a trailing slash", () => {
    expect(joinUrl(new URL("https://h.example/"), "v1/models")).toBe("https://h.example/v1/models");
    expect(joinUrl(new URL("https://h.example"), "/v1/models")).toBe("https://h.example/v1/models");
  });

  it("keeps a path prefix the base already has", () => {
    expect(joinUrl(new URL("https://h.example/gateway"), "v1/models")).toBe(
      "https://h.example/gateway/v1/models",
    );
  });

  it("returns the base itself for an empty path", () => {
    expect(joinUrl(new URL("https://h.example/gateway"), "")).toBe("https://h.example/gateway/");
  });
});

describe("classifyStatus", () => {
  it.each([
    [200, "answers"],
    [401, "unauthorized"],
    [404, "no such path"],
    [405, "path exists, method not allowed"],
    [400, "path exists, request rejected"],
    [429, "rate limited"],
    [503, "server error"],
    [undefined, "no response"],
  ])("maps %s to %s", (status, expected) => {
    expect(classifyStatus(status)).toBe(expected);
  });
});

describe("model discovery", () => {
  it("reads the common model-list shapes", () => {
    expect(extractModelIds({ data: [{ id: "a" }, { id: "b" }] })).toEqual(["a", "b"]);
    expect(extractModelIds({ models: [{ name: "c" }] })).toEqual(["c"]);
    expect(extractModelIds(["d", "e"])).toEqual(["d", "e"]);
  });

  it("returns nothing for other bodies", () => {
    expect(extractModelIds({ openapi: "3.0" })).toEqual([]);
    expect(extractModelIds(undefined)).toEqual([]);
  });

  it("picks only a model the gateway itself lists as Sonnet", () => {
    expect(pickSonnetModel(["gpt-x", "claude-Sonnet-9", "haiku"])).toBe("claude-Sonnet-9");
    expect(pickSonnetModel(["gpt-x", "haiku"])).toBeUndefined();
  });

  it("shortens a long model list", () => {
    const ids = Array.from({ length: 20 }, (_, index) => `m${index}`);

    expect(listModels(ids)).toMatch(/and 5 more\)$/);
    expect(listModels(["only"])).toBe("only");
  });
});

describe("parseJson", () => {
  it("returns undefined for empty or invalid text instead of throwing", () => {
    expect(parseJson("")).toBeUndefined();
    expect(parseJson(undefined)).toBeUndefined();
    expect(parseJson("{oops")).toBeUndefined();
    expect(parseJson('{"a":1}')).toEqual({ a: 1 });
  });
});

describe("summarizeSse", () => {
  it("describes an OpenAI-style stream", () => {
    const summary = summarizeSse(
      'data: {"choices":[]}\n\ndata: {"usage":{"x":1}}\n\ndata: [DONE]\n',
    );

    expect(summary).toMatchObject({
      isSse: true,
      dataLines: 3,
      doneSentinel: true,
      mentionsUsage: true,
    });
    expect(describeSse(summary)).toMatch(/ends with \[DONE\], usage present/);
  });

  it("collects event names from an Anthropic-style stream", () => {
    const summary = summarizeSse(
      "event: message_start\ndata: {}\n\nevent: message_stop\ndata: {}\n",
    );

    expect(summary.eventNames).toEqual(["message_start", "message_stop"]);
    expect(summary.doneSentinel).toBe(false);
  });

  it("recognizes a body that is not a stream", () => {
    expect(describeSse(summarizeSse('{"error":"nope"}'))).toBe("not server-sent events");
  });
});

describe("truncate", () => {
  it("collapses whitespace and cuts long text", () => {
    expect(truncate("a\n  b")).toBe("a b");
    expect(truncate("x".repeat(300))).toHaveLength(123);
  });
});

describe("renderSummary", () => {
  it("renders findings and stages and escapes table separators", () => {
    const markdown = renderSummary({
      startedAt: "2026-11-30T00:00:00.000Z",
      baseUrl: "https://h.example/",
      model: undefined,
      findings: ["one finding"],
      stages: [
        {
          sequence: 1,
          name: "discover root",
          method: "GET",
          path: "/",
          status: 200,
          verdict: "answers",
          contentType: "text/html",
          latencyMs: 12,
          notes: ["a | b"],
        },
      ],
    });

    expect(markdown).toContain("- one finding");
    expect(markdown).toContain("none (not found or not given)");
    expect(markdown).toContain("a \\| b");
    expect(markdown).toContain("| 1 | discover root | GET / | 200 | answers | text/html | 12 ms |");
  });
});
