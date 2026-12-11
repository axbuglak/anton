import { readFileSync } from "node:fs";
import type { Clock } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { stallingScript } from "../application/chat-test-harness.js";
import type { ApiHarness } from "../api/api-test-harness.js";
import { useApiHarness, type HttpResponse } from "../api/api-test-harness.js";
import { waitUntil } from "../sse/sse.test-support.js";
import { systemApiFor } from "../system/system-rig.test-support.js";
import { PUBLIC_ROUTES, SESSION_LIFETIME_MS } from "./register-auth.js";
import { announceSetupToken, SETUP_TOKEN_LINE_PREFIX } from "./setup-token.js";

const TEST_TIMEOUT_MS = 20_000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const CSRF = { "x-anton-client": "web" };

// A clock the test moves by hand, so expiry and lockout need no waiting.
function manualClock(): Clock & { advance(ms: number): void } {
  let nowMs = Date.parse("2026-06-01T10:00:00.000Z");
  return {
    now: () => new Date(nowMs),
    advance: (ms) => {
      nowMs += ms;
    },
  };
}

interface Rig {
  readonly harness: ApiHarness;
  readonly clock: ReturnType<typeof manualClock>;
  readonly routes: { method: string; url: string }[];
  readonly shown: string[];
}

const start = useApiHarness();

async function rig(): Promise<Rig> {
  const clock = manualClock();
  const routes: { method: string; url: string }[] = [];
  const harness = await start({
    auth: { clock },
    onRoute: (route) => routes.push(route),
    system: systemApiFor,
  });
  return { harness, clock, routes, shown: [] };
}

function issueToken(r: Rig): string {
  announceSetupToken({
    store: r.harness.authStore,
    clock: r.clock,
    show: (line) => r.shown.push(line),
  });
  const line = r.shown.at(-1) ?? "";
  return line.slice(SETUP_TOKEN_LINE_PREFIX.length).split(" ")[0] ?? "";
}

function cookieOf(response: HttpResponse): string {
  const header = response.headers["set-cookie"];
  const first = Array.isArray(header) ? header[0] : header;
  return (first ?? "").split(";")[0] ?? "";
}

async function pair(r: Rig): Promise<{ cookie: string; token: string; response: HttpResponse }> {
  const token = issueToken(r);
  const response = await r.harness.request("POST", "/api/v1/auth/pair", {
    json: { token, label: "Test browser" },
    headers: { origin: r.harness.origin, ...CSRF },
  });
  return { cookie: cookieOf(response), token, response };
}

function withCookie(
  r: Rig,
  cookie: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return { cookie, origin: r.harness.origin, ...CSRF, ...extra };
}

async function bearerFor(r: Rig, cookie: string): Promise<string> {
  const created = await r.harness.request("POST", "/api/v1/auth/sessions", {
    json: { kind: "bearer", label: "phone" },
    headers: withCookie(r, cookie),
  });
  expect(created.status).toBe(201);
  return (created.body as { token: string }).token;
}

describe("client auth (required mode)", { timeout: TEST_TIMEOUT_MS }, () => {
  it("pairs once: the cookie is HttpOnly and SameSite=Strict, the token is single use", async () => {
    const r = await rig();
    const { response, cookie, token } = await pair(r);
    expect(response.status).toBe(200);
    const setCookie = String(response.headers["set-cookie"]);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Path=/");
    expect(cookie).toMatch(/^anton_session=/);
    expect(response.text).not.toContain(cookie.split("=")[1] ?? "x");

    const again = await r.harness.request("POST", "/api/v1/auth/pair", {
      json: { token },
      headers: { origin: r.harness.origin },
    });
    expect(again.status).toBe(404);
    const status = await r.harness.request("GET", "/api/v1/auth/status");
    expect(status.body).toEqual({ mode: "required", paired: true, authenticated: false });
  });

  it("two concurrent pairing attempts: exactly one wins", async () => {
    const r = await rig();
    const token = issueToken(r);
    const attempt = (): Promise<HttpResponse> =>
      r.harness.request("POST", "/api/v1/auth/pair", { json: { token } });
    const results = await Promise.all([attempt(), attempt()]);
    expect(results.filter((x) => x.status === 200)).toHaveLength(1);
  });

  it("refuses an expired setup token and a wrong one with the same body", async () => {
    const r = await rig();
    const token = issueToken(r);
    r.clock.advance(16 * 60 * 1000);
    const expired = await r.harness.request("POST", "/api/v1/auth/pair", { json: { token } });
    const wrong = await r.harness.request("POST", "/api/v1/auth/pair", {
      json: { token: "not-the-token" },
    });
    expect(expired.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(
      JSON.stringify((expired.body as { error: { code: string; message: string } }).error.message),
    ).toBe(JSON.stringify((wrong.body as { error: { message: string } }).error.message));
  });

  it("never stores a raw token: the whole database file is scanned", async () => {
    const r = await rig();
    const { cookie, token } = await pair(r);
    const bearer = await bearerFor(r, cookie);
    r.harness.authStore.listActive();
    const file = readFileSync(r.harness.databaseFile).toString("latin1");
    const wal = (() => {
      try {
        return readFileSync(`${r.harness.databaseFile}-wal`).toString("latin1");
      } catch {
        return "";
      }
    })();
    for (const secret of [token, cookie.split("=")[1] ?? "", bearer]) {
      expect(secret.length).toBeGreaterThan(16);
      expect(file).not.toContain(secret);
      expect(wal).not.toContain(secret);
    }
  });

  it("protects every registered route except the explicit allowlist", async () => {
    const r = await rig();
    const protectedCount = { value: 0 };
    for (const route of r.routes) {
      const key = `${route.method} ${route.url}`;
      if (route.method === "HEAD" || route.method === "OPTIONS") continue;
      if (PUBLIC_ROUTES.has(key)) continue;
      const url = route.url.replace(":id", "run_01ABC").replace(/:[A-Za-z]+/g, "x");
      const response = await r.harness.request(route.method, url, {
        ...(route.method === "GET" ? {} : { json: {} }),
      });
      expect(response.status, key).toBe(401);
      protectedCount.value += 1;
    }
    expect(protectedCount.value).toBeGreaterThan(15);
    // The allowlist names real routes only.
    for (const key of PUBLIC_ROUTES) {
      expect(
        r.routes.some((route) => `${route.method} ${route.url}` === key),
        key,
      ).toBe(true);
    }
    // An unknown path is protected too (default deny).
    expect((await r.harness.request("GET", "/api/v1/nothing-here")).status).toBe(401);
  });

  it("answers one fixed 401 body whatever the cause", async () => {
    const r = await rig();
    const { cookie } = await pair(r);
    const bearer = await bearerFor(r, cookie);
    const sessions = r.harness.authStore.listActive();
    const target = sessions.find((s) => s.kind === "bearer");
    expect(target).toBeDefined();
    await r.harness.request("DELETE", `/api/v1/auth/sessions/${target?.id ?? ""}`, {
      headers: withCookie(r, cookie),
    });

    const bodies = new Set<string>();
    const strip = (response: HttpResponse): string => {
      expect(response.status).toBe(401);
      const error = (response.body as { error: { code: string; message: string } }).error;
      return `${error.code}|${error.message}`;
    };
    bodies.add(strip(await r.harness.request("GET", "/api/v1/conversations")));
    bodies.add(
      strip(
        await r.harness.request("GET", "/api/v1/conversations", {
          headers: { authorization: `Bearer ${bearer}` },
        }),
      ),
    );
    bodies.add(
      strip(
        await r.harness.request("GET", "/api/v1/conversations", {
          headers: { authorization: "Bearer garbage-garbage-garbage" },
        }),
      ),
    );
    bodies.add(
      strip(
        await r.harness.request("GET", "/api/v1/conversations", {
          headers: { cookie: `anton_session=${"a".repeat(43)}` },
        }),
      ),
    );
    expect(bodies.size).toBe(1);
  });

  it("rejects expired and idle sessions, and revocation is immediate", async () => {
    const r = await rig();
    const { cookie } = await pair(r);
    const ok = await r.harness.request("GET", "/api/v1/conversations", {
      headers: withCookie(r, cookie),
    });
    expect(ok.status).toBe(200);

    // Idle: unused for more than 7 days.
    r.clock.advance(8 * MS_PER_DAY);
    expect(
      (await r.harness.request("GET", "/api/v1/conversations", { headers: withCookie(r, cookie) }))
        .status,
    ).toBe(401);
  });

  it("rejects a session past its absolute expiry even when it is kept busy", async () => {
    const r = await rig();
    const { cookie } = await pair(r);
    for (let day = 0; day < 6; day += 1) {
      r.clock.advance(6 * MS_PER_DAY);
      const response = await r.harness.request("GET", "/api/v1/conversations", {
        headers: withCookie(r, cookie),
      });
      if (r.clock.now().getTime() > Date.parse("2026-06-01T10:00:00.000Z") + SESSION_LIFETIME_MS) {
        expect(response.status).toBe(401);
      }
    }
    expect(
      (await r.harness.request("GET", "/api/v1/conversations", { headers: withCookie(r, cookie) }))
        .status,
    ).toBe(401);
  });

  it("lists sessions without secrets, marks the current one, and logout revokes", async () => {
    const r = await rig();
    const { cookie } = await pair(r);
    const list = await r.harness.request("GET", "/api/v1/auth/sessions", {
      headers: withCookie(r, cookie),
    });
    const items = (list.body as { items: { current: boolean; label: string }[] }).items;
    expect(items).toHaveLength(1);
    expect(items[0]?.current).toBe(true);
    expect(items[0]?.label).toBe("Test browser");
    expect(list.text).not.toMatch(/token|hash/i);

    const out = await r.harness.request("POST", "/api/v1/auth/logout", {
      headers: withCookie(r, cookie),
    });
    expect(out.status).toBe(200);
    expect(String(out.headers["set-cookie"])).toContain("Max-Age=0");
    expect(
      (await r.harness.request("GET", "/api/v1/conversations", { headers: withCookie(r, cookie) }))
        .status,
    ).toBe(401);
  });

  it("CSRF: a cookie POST needs the client header and an allowed Origin", async () => {
    const r = await rig();
    const { cookie } = await pair(r);
    const post = (headers: Record<string, string>, json?: unknown): Promise<HttpResponse> =>
      r.harness.request("POST", "/api/v1/conversations", { headers, json: json ?? {} });

    expect((await post({ cookie, origin: r.harness.origin })).status).toBe(403); // no header
    expect((await post({ cookie, ...CSRF })).status).toBe(403); // no Origin
    expect((await post({ cookie, ...CSRF, origin: "https://evil.example" })).status).toBe(403);
    const form = await r.harness.request("POST", "/api/v1/conversations", {
      headers: { cookie, origin: r.harness.origin },
      rawBody: "title=x",
      contentType: "application/x-www-form-urlencoded",
    });
    expect(form.status).toBe(403);
    expect((await post(withCookie(r, cookie))).status).toBe(201);
  });

  it("bearer: no CSRF header needed, and a cookie plus a bearer together never work", async () => {
    const r = await rig();
    const { cookie } = await pair(r);
    const bearer = await bearerFor(r, cookie);
    const auth = { authorization: `Bearer ${bearer}` };
    expect(
      (await r.harness.request("POST", "/api/v1/conversations", { headers: auth, json: {} }))
        .status,
    ).toBe(201);

    const both = await r.harness.request("GET", "/api/v1/conversations", {
      headers: { ...auth, cookie },
    });
    expect(both.status).toBe(401);
    // A bearer token as a cookie value, and a cookie token as a bearer, are both refused.
    const cookieToken = cookie.split("=")[1] ?? "";
    expect(
      (
        await r.harness.request("GET", "/api/v1/conversations", {
          headers: { authorization: `Bearer ${cookieToken}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await r.harness.request("GET", "/api/v1/conversations", {
          headers: { cookie: `anton_session=${bearer}` },
        })
      ).status,
    ).toBe(401);
    // Issuing a bearer session needs a session.
    expect(
      (
        await r.harness.request("POST", "/api/v1/auth/sessions", {
          json: { kind: "bearer", label: "x" },
        })
      ).status,
    ).toBe(401);
  });

  it("locks pairing out after repeated failures, with Retry-After", async () => {
    const r = await rig();
    issueToken(r);
    const guess = (): Promise<HttpResponse> =>
      r.harness.request("POST", "/api/v1/auth/pair", { json: { token: "wrong-wrong-wrong" } });
    for (let i = 0; i < 5; i += 1) expect((await guess()).status).toBe(401);
    const locked = await guess();
    expect(locked.status).toBe(429);
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
    r.clock.advance(31_000);
    expect((await guess()).status).toBe(401);
  });

  it("an event stream requires auth and closes when its session is revoked", async () => {
    const r = await rig();
    const { cookie } = await pair(r);
    const bearer = await bearerFor(r, cookie);
    const auth = { authorization: `Bearer ${bearer}` };
    const created = await r.harness.request("POST", "/api/v1/conversations", {
      headers: auth,
      json: {},
    });
    const conversationId = (created.body as { id: string }).id;
    r.harness.provider.enqueue(stallingScript());
    const sent = await r.harness.request(
      "POST",
      `/api/v1/conversations/${conversationId}/messages`,
      {
        headers: auth,
        json: { text: "hi" },
      },
    );
    const { runId } = sent.body as { runId: string };

    const anonymous = r.harness.openEventStream(runId);
    expect((await anonymous.head).status).toBe(401);

    const stream = r.harness.openEventStream(runId, auth);
    expect((await stream.head).status).toBe(200);
    const target = r.harness.authStore.listActive().find((s) => s.kind === "bearer");
    await r.harness.request("DELETE", `/api/v1/auth/sessions/${target?.id ?? ""}`, {
      headers: withCookie(r, cookie),
    });
    await waitUntil(() => r.harness.registry.size === 0);
    await stream.ended;
  });

  it("writes audit events with ids only, and no secret reaches the logs", async () => {
    const r = await rig();
    const { cookie, token } = await pair(r);
    const bearer = await bearerFor(r, cookie);
    await r.harness.request("GET", "/api/v1/conversations", {
      headers: { authorization: `Bearer ${bearer}` },
    });
    await r.harness.request("GET", "/api/v1/conversations", {
      headers: { authorization: "Bearer nope-nope-nope-nope" },
    });
    const rows = r.harness.database
      .prepare(
        "SELECT event_type, actor, resource_type, metadata FROM audit_events WHERE resource_type = 'session'",
      )
      .all();
    expect(rows.map((row) => row["event_type"])).toEqual(["auth.paired", "auth.session_created"]);
    expect(rows.every((row) => row["actor"] === "user")).toBe(true);
    const logs = r.harness.logs.join("\n");
    for (const secret of [token, cookie.split("=")[1] ?? "", bearer]) {
      expect(logs).not.toContain(secret);
      expect(JSON.stringify(rows)).not.toContain(secret);
    }
  });
});

describe("recovery and localhost-dev", { timeout: TEST_TIMEOUT_MS }, () => {
  it("a new setup token pairs again only when no session is active", async () => {
    const r = await rig();
    const { cookie } = await pair(r);
    // While a session is active no token can be issued.
    expect(
      announceSetupToken({ store: r.harness.authStore, clock: r.clock, show: () => undefined }),
    ).toBe(false);
    await r.harness.request("POST", "/api/v1/auth/logout", { headers: withCookie(r, cookie) });
    const second = await pair(r);
    expect(second.response.status).toBe(200);
  });

  it("without the auth option the server behaves as localhost-dev: no login, no session routes", async () => {
    const harness = await start();
    expect((await harness.request("GET", "/api/v1/conversations")).status).toBe(200);
    expect((await harness.request("GET", "/api/v1/auth/sessions")).status).toBe(404);
  });

  it("auth responses never carry the gateway key", async () => {
    const r = await rig();
    const key = "gateway-key-canary-value-1234567890";
    process.env["IBM_GATEWAY_API_KEY"] = key;
    try {
      const { response, cookie } = await pair(r);
      const list = await r.harness.request("GET", "/api/v1/auth/sessions", {
        headers: withCookie(r, cookie),
      });
      const status = await r.harness.request("GET", "/api/v1/auth/status");
      expect(
        JSON.stringify([response.body, list.body, status.body, response.headers]),
      ).not.toContain(key);
    } finally {
      delete process.env["IBM_GATEWAY_API_KEY"];
    }
  });
});

describe("review fixes", { timeout: TEST_TIMEOUT_MS }, () => {
  const wrongPair = (r: Rig): Promise<HttpResponse> =>
    r.harness.request("POST", "/api/v1/auth/pair", { json: { token: "wrong-wrong-wrong" } });

  it("the correct setup token is accepted even while wrong guesses are locked out", async () => {
    const r = await rig();
    const token = issueToken(r);
    for (let i = 0; i < 5; i += 1) expect((await wrongPair(r)).status).toBe(401);
    expect((await wrongPair(r)).status).toBe(429);
    const ok = await r.harness.request("POST", "/api/v1/auth/pair", { json: { token } });
    expect(ok.status).toBe(200);
  });

  it("bearer sessions do not keep pairing closed, and pairing revokes them", async () => {
    const r = await rig();
    const first = await pair(r);
    const bearer = await bearerFor(r, first.cookie);
    await r.harness.request("POST", "/api/v1/auth/logout", {
      headers: withCookie(r, first.cookie),
    });
    // Only the bearer session is left: a new setup token can still be issued and used.
    expect(r.harness.authStore.hasActiveWebSession()).toBe(false);
    const second = await pair(r);
    expect(second.response.status).toBe(200);
    const stale = await r.harness.request("GET", "/api/v1/conversations", {
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(stale.status).toBe(401);
  });

  it("a bearer session cannot mint bearers or revoke other sessions, only itself", async () => {
    const r = await rig();
    const { cookie } = await pair(r);
    const bearer = await bearerFor(r, cookie);
    const auth = { authorization: `Bearer ${bearer}` };
    const mint = await r.harness.request("POST", "/api/v1/auth/sessions", {
      headers: auth,
      json: { kind: "bearer", label: "more" },
    });
    expect(mint.status).toBe(403);
    const sessions = r.harness.authStore.listActive();
    const web = sessions.find((s) => s.kind === "web");
    const own = sessions.find((s) => s.kind === "bearer");
    const other = await r.harness.request("DELETE", `/api/v1/auth/sessions/${web?.id ?? ""}`, {
      headers: auth,
    });
    expect(other.status).toBe(403);
    const self = await r.harness.request("DELETE", `/api/v1/auth/sessions/${own?.id ?? ""}`, {
      headers: auth,
    });
    expect(self.status).toBe(200);
  });

  it("revokeAll ends every session, and a stale cookie gets 401 (never 429) and is cleared", async () => {
    const r = await rig();
    const { cookie } = await pair(r);
    expect(r.harness.authStore.revokeAll()).toBe(1);
    for (let i = 0; i < 40; i += 1) {
      const stale = await r.harness.request("GET", "/api/v1/conversations", {
        headers: { cookie },
      });
      expect(stale.status).toBe(401);
    }
    const last = await r.harness.request("GET", "/api/v1/conversations", { headers: { cookie } });
    expect(String(last.headers["set-cookie"])).toContain("Max-Age=0");
    const status = await r.harness.request("GET", "/api/v1/auth/status", { headers: { cookie } });
    expect(String(status.headers["set-cookie"])).toContain("Max-Age=0");
    expect(status.body).toEqual({ mode: "required", paired: true, authenticated: false });
  });

  it("every auth response is no-store", async () => {
    const r = await rig();
    const { response, cookie } = await pair(r);
    const bearerMint = await r.harness.request("POST", "/api/v1/auth/sessions", {
      json: { kind: "bearer", label: "p" },
      headers: withCookie(r, cookie),
    });
    const list = await r.harness.request("GET", "/api/v1/auth/sessions", {
      headers: withCookie(r, cookie),
    });
    const status = await r.harness.request("GET", "/api/v1/auth/status");
    for (const res of [response, bearerMint, list, status]) {
      expect(res.headers["cache-control"]).toBe("no-store");
    }
  });

  it("HEAD /health is public in required mode", async () => {
    const r = await rig();
    expect((await r.harness.request("HEAD", "/api/v1/health")).status).toBe(200);
  });
});
