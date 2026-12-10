import { describe, expect, it } from "vitest";
import { BRAVE_ENDPOINT, createBraveSearchProvider } from "./brave-provider.js";
import { WebSearchError } from "./search-provider.js";

const KEY = "BSA-test-key-0123456789";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function providerWith(handler: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const fakeFetch = ((input: URL, init: RequestInit) => {
    calls.push({ url: input, init });
    return Promise.resolve(handler(input, init));
  }) as unknown as typeof fetch;
  return { calls, provider: createBraveSearchProvider({ apiKey: KEY, fetch: fakeFetch }) };
}

async function failureOf(promise: Promise<unknown>): Promise<WebSearchError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WebSearchError) return error;
    throw error;
  }
  throw new Error("expected a failure");
}

describe("createBraveSearchProvider", () => {
  it("sends the key as a header only and the query as parameters", async () => {
    const { provider, calls } = providerWith(() => jsonResponse({ web: { results: [] } }));
    await provider.search({ query: "berlin weather", limit: 3 });
    const call = calls[0];
    expect(`${call?.url.origin ?? ""}${call?.url.pathname ?? ""}`).toBe(BRAVE_ENDPOINT);
    expect(call?.url.searchParams.get("q")).toBe("berlin weather");
    expect(call?.url.searchParams.get("count")).toBe("3");
    expect(call?.url.href).not.toContain(KEY);
    expect((call?.init.headers as Record<string, string>)["X-Subscription-Token"]).toBe(KEY);
    expect(call?.init.redirect).toBe("error");
  });

  it("maps results to plain text, drops unsafe URLs and respects the limit", async () => {
    const { provider } = providerWith(() =>
      jsonResponse({
        web: {
          results: [
            {
              title: "<strong>Hello</strong> &amp; world",
              url: "https://www.example.com/a?b=1",
              description: "Line<br>one‮ <script>alert(1)</script> &lt;b&gt;",
            },
            { title: "js", url: "javascript:alert(1)", description: "x" },
            { title: "creds", url: "https://user:pw@example.org/", description: "x" },
            { title: "two", url: "https://example.net/", description: "y" },
            { title: "three", url: "https://example.io/", description: "z" },
          ],
        },
      }),
    );
    const results = await provider.search({ query: "q", limit: 2 });
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      title: "Hello & world",
      url: "https://www.example.com/a?b=1",
      snippet: "Line one alert(1) <b>",
      domain: "example.com",
    });
    expect(results[1]?.url).toBe("https://example.net/");
  });

  it("caps title and snippet length", async () => {
    const { provider } = providerWith(() =>
      jsonResponse({
        web: {
          results: [
            { title: "t".repeat(1000), url: "https://a.io/", description: "d".repeat(5000) },
          ],
        },
      }),
    );
    const [hit] = await provider.search({ query: "q", limit: 1 });
    expect(hit?.title.length).toBeLessThanOrEqual(203);
    expect(hit?.snippet.length).toBeLessThanOrEqual(503);
  });

  it("returns an empty list when the response has no web section", async () => {
    const { provider } = providerWith(() => jsonResponse({}));
    expect(await provider.search({ query: "q", limit: 3 })).toEqual([]);
  });

  it.each([
    [401, "auth_failed"],
    [403, "auth_failed"],
    [429, "rate_limited"],
    [500, "unavailable"],
    [503, "unavailable"],
    [400, "bad_response"],
  ])("maps HTTP %i to %s without leaking the key or body", async (status, code) => {
    const { provider } = providerWith(() => new Response(`secret ${KEY} body`, { status }));
    const error = await failureOf(provider.search({ query: "q", limit: 1 }));
    expect(error.code).toBe(code);
    expect(error.message).not.toContain(KEY);
    expect(error.message).not.toContain("body");
  });

  it("maps invalid JSON and an unexpected shape to bad_response", async () => {
    const invalidJson = providerWith(() => new Response("not json", { status: 200 }));
    expect((await failureOf(invalidJson.provider.search({ query: "q", limit: 1 }))).code).toBe(
      "bad_response",
    );
    const wrongShape = providerWith(() => jsonResponse({ web: { results: "no" } }));
    expect((await failureOf(wrongShape.provider.search({ query: "q", limit: 1 }))).code).toBe(
      "bad_response",
    );
  });

  it("refuses an oversized response", async () => {
    const { provider } = providerWith(() => new Response("x".repeat(1_100_000), { status: 200 }));
    expect((await failureOf(provider.search({ query: "q", limit: 1 }))).code).toBe("bad_response");
  });

  it("hides a network error that carries the request URL", async () => {
    const { provider } = providerWith(() => {
      throw new Error(`connect failed ${BRAVE_ENDPOINT}?q=private&key=${KEY}`);
    });
    const error = await failureOf(provider.search({ query: "private", limit: 1 }));
    expect(error.code).toBe("unavailable");
    expect(error.message).not.toContain("private");
    expect(error.message).not.toContain(KEY);
  });

  it("times out when the server never answers", async () => {
    const fakeFetch = ((_url: URL, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      })) as unknown as typeof fetch;
    const provider = createBraveSearchProvider({ apiKey: KEY, fetch: fakeFetch, timeoutMs: 20 });
    expect((await failureOf(provider.search({ query: "q", limit: 1 }))).code).toBe("timeout");
  });
});
