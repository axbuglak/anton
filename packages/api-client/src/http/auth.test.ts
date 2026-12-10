import { describe, expect, it } from "vitest";
import { createApiClient } from "./index.js";

const SESSION = {
  id: "ses_01ABC",
  kind: "web",
  label: "Browser",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastSeenAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-02-01T00:00:00.000Z",
  current: true,
};

function stub(body: unknown): { fetch: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    calls,
    fetch: (input, init) => {
      calls.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        init: init ?? {},
      });
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    },
  };
}

describe("auth calls", () => {
  it("getAuthStatus is a plain GET, same-origin credentials, no CSRF header", async () => {
    const { fetch, calls } = stub({ mode: "required", paired: true, authenticated: false });
    expect(await createApiClient({ fetch }).getAuthStatus()).toEqual({
      mode: "required",
      paired: true,
      authenticated: false,
    });
    expect(calls[0]?.url).toBe("/api/v1/auth/status");
    expect(calls[0]?.init.credentials).toBe("same-origin");
    expect((calls[0]?.init.headers as Record<string, string>)["X-Anton-Client"]).toBeUndefined();
  });

  it("pair posts the token with the CSRF header and no other storage", async () => {
    const { fetch, calls } = stub({ session: SESSION });
    await createApiClient({ fetch }).pair({ token: "setup-token", label: "Mac" });
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(calls[0]?.url).toBe("/api/v1/auth/pair");
    expect(calls[0]?.init.method).toBe("POST");
    expect(headers["X-Anton-Client"]).toBe("web");
    expect(calls[0]?.init.body).toBe('{"token":"setup-token","label":"Mac"}');
  });

  it("revokeSession validates the id before any request", async () => {
    const { fetch, calls } = stub({ ok: true });
    const client = createApiClient({ fetch });
    await expect(client.revokeSession("../x")).rejects.toThrow();
    expect(calls).toHaveLength(0);
    await client.revokeSession("ses_01ABC");
    expect(calls[0]?.url).toBe("/api/v1/auth/sessions/ses_01ABC");
    expect(calls[0]?.init.method).toBe("DELETE");
  });

  it("logout and listSessions use the documented paths", async () => {
    const { fetch, calls } = stub({ ok: true });
    await createApiClient({ fetch }).logout();
    expect(calls[0]?.url).toBe("/api/v1/auth/logout");
    const listed = stub({ items: [SESSION] });
    await createApiClient({ fetch: listed.fetch }).listSessions();
    expect(listed.calls[0]?.url).toBe("/api/v1/auth/sessions");
  });
});
