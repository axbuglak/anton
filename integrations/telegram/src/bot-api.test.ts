import { describe, expect, it, vi } from "vitest";
import { TelegramApiError, createBotApi } from "./bot-api.js";
import { createFakeBotApi } from "./testing/fake-bot-api.js";

const TOKEN = "123456789:AAExampleTokenValueForTestsOnly_0123456789";

async function failure(promise: Promise<unknown>): Promise<TelegramApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TelegramApiError) return error;
    throw error;
  }
  throw new Error("expected a failure");
}

describe("createBotApi", () => {
  it("puts the token only in the URL path and sends no parse_mode", async () => {
    const fake = createFakeBotApi();
    const api = createBotApi({ token: TOKEN, fetch: fake.fetch });
    await api.sendMessage({ chatId: 1, text: "plain *text* <b>x</b>" });
    expect(fake.urls[0]).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(JSON.stringify(fake.sent)).not.toContain("parse_mode");
    expect(fake.sent[0]?.text).toBe("plain *text* <b>x</b>");
  });

  it("asks only for the update kinds it handles", async () => {
    let body = "";
    const api = createBotApi({
      token: TOKEN,
      fetch: ((_url: string, init: RequestInit) => {
        body = typeof init.body === "string" ? init.body : "";
        return Promise.resolve(new Response(JSON.stringify({ ok: true, result: [] })));
      }) as unknown as typeof fetch,
    });
    await api.getUpdates({
      offset: 7,
      limit: 20,
      timeoutSeconds: 25,
      signal: new AbortController().signal,
    });
    expect(JSON.parse(body)).toMatchObject({
      offset: 7,
      limit: 20,
      timeout: 25,
      allowed_updates: ["message", "callback_query"],
    });
  });

  it("maps statuses to closed codes and reads retry_after from a 429", async () => {
    const fake = createFakeBotApi();
    const api = createBotApi({ token: TOKEN, fetch: fake.fetch });
    fake.failNext("sendMessage", 401);
    expect((await failure(api.sendMessage({ chatId: 1, text: "x" }))).code).toBe("unauthorized");
    fake.failNext("sendMessage", 403);
    expect((await failure(api.sendMessage({ chatId: 1, text: "x" }))).code).toBe("forbidden");
    fake.failNext("sendMessage", 502);
    expect((await failure(api.sendMessage({ chatId: 1, text: "x" }))).code).toBe("server_error");
    fake.failNext("sendMessage", 429, { ok: false, parameters: { retry_after: 7 } });
    const limited = await failure(api.sendMessage({ chatId: 1, text: "x" }));
    expect(limited.code).toBe("rate_limited");
    expect(limited.retryAfterSeconds).toBe(7);
  });

  it("a network failure carries no URL, no token and no upstream message", async () => {
    const fake = createFakeBotApi();
    const api = createBotApi({ token: TOKEN, fetch: fake.fetch });
    fake.networkErrorNext("sendMessage");
    const error = await failure(api.sendMessage({ chatId: 1, text: "x" }));
    expect(error.code).toBe("network");
    const dump =
      JSON.stringify(error, Object.getOwnPropertyNames(error)) +
      String(error) +
      (error.stack ?? "");
    expect(dump).not.toContain(TOKEN);
    expect(dump).not.toContain("api.telegram.org");
  });

  it("an upstream description is never copied into the error", async () => {
    const fake = createFakeBotApi();
    const api = createBotApi({ token: TOKEN, fetch: fake.fetch });
    fake.failNext("sendMessage", 400, {
      ok: false,
      description: `Bad Request: bot${TOKEN} leaked`,
    });
    const error = await failure(api.sendMessage({ chatId: 1, text: "x" }));
    expect(error.code).toBe("bad_request");
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(TOKEN);
  });

  it("refuses a redirect and a malformed body", async () => {
    let init: RequestInit | undefined;
    const api = createBotApi({
      token: TOKEN,
      fetch: ((_url: string, request: RequestInit) => {
        init = request;
        return Promise.resolve(new Response("not json", { status: 200 }));
      }) as unknown as typeof fetch,
    });
    expect((await failure(api.getMe())).code).toBe("bad_response");
    expect(init?.redirect).toBe("error");
  });

  it("reports an abort by the caller as aborted", async () => {
    const fake = createFakeBotApi();
    const api = createBotApi({ token: TOKEN, fetch: fake.fetch });
    const controller = new AbortController();
    const promise = api.getUpdates({
      offset: undefined,
      limit: 1,
      timeoutSeconds: 25,
      signal: controller.signal,
    });
    await vi.waitFor(() => {
      expect(fake.openPolls()).toBe(1);
    });
    controller.abort();
    expect((await failure(promise)).code).toBe("aborted");
  });
});
