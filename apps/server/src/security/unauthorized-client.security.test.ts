import { describe, expect, it } from "vitest";
import { useApiHarness } from "../api/api-test-harness.js";
import type { HttpResponse, ApiHarness } from "../api/api-test-harness.js";
import { PUBLIC_ROUTES } from "../auth/register-auth.js";
import { announceSetupToken, SETUP_TOKEN_LINE_PREFIX } from "../auth/setup-token.js";
import { loadConfig } from "../config/load-config.js";
import { ConfigError } from "../config/config-error.js";
import { stallingScript } from "../application/chat-test-harness.js";
import { taskRigFor } from "../api/task-rig.test-support.js";
import { systemApiFor } from "../system/system-rig.test-support.js";
import { integrationApiFor } from "../integrations/integration-rig.test-support.js";

// Unauthorized client (spec 18.2, ADR-0042), REST and SSE, with ANTON_AUTH_MODE=required.
// Boundary: default deny, one fixed 401 body whatever the cause, CSRF on cookie writes, and a
// startup that refuses an unsafe exposure.

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const CSRF = { "x-anton-client": "web" };
const FIXED_401 = { code: "unauthorized" };

function manualClock() {
  let nowMs = Date.parse("2026-06-01T10:00:00.000Z");
  return {
    now: () => new Date(nowMs),
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

const start = useApiHarness();

async function required() {
  const clock = manualClock();
  const routes: { method: string; url: string }[] = [];
  const harness = await start({
    auth: { clock },
    onRoute: (route) => routes.push(route),
    integrations: integrationApiFor,
    tasks: (database) => taskRigFor(database).deps,
    system: systemApiFor,
  });
  return { harness, clock, routes };
}

function setupToken(harness: ApiHarness, clock: ReturnType<typeof manualClock>): string {
  const shown: string[] = [];
  announceSetupToken({ store: harness.authStore, clock, show: (line) => shown.push(line) });
  return (shown.at(-1) ?? "").slice(SETUP_TOKEN_LINE_PREFIX.length).split(" ")[0] ?? "";
}

async function pair(harness: ApiHarness, clock: ReturnType<typeof manualClock>) {
  const response = await harness.request("POST", "/api/v1/auth/pair", {
    json: { token: setupToken(harness, clock), label: "browser" },
    headers: { origin: harness.origin, ...CSRF },
  });
  const header = response.headers["set-cookie"];
  const cookie = ((Array.isArray(header) ? header[0] : header) ?? "").split(";")[0] ?? "";
  return { cookie, headers: { cookie, origin: harness.origin, ...CSRF } };
}

async function bearerOf(
  harness: ApiHarness,
  cookieHeaders: Record<string, string>,
): Promise<string> {
  const response = await harness.request("POST", "/api/v1/auth/sessions", {
    json: { kind: "bearer", label: "phone" },
    headers: cookieHeaders,
  });
  return (response.body as { token: string }).token;
}

/** The fixed 401 body, without the per-request id. */
function errorOf(response: HttpResponse): { code: string; message: string } {
  expect(response.status).toBe(401);
  const { code, message } = (response.body as { error: { code: string; message: string } }).error;
  return { code, message };
}

function concreteUrl(url: string): string {
  return url.replace(/:[A-Za-z]+/g, "run_01ABCDEFGHJKMNPQRSTVWXYZ01");
}

describe("every protected route rejects an anonymous client", () => {
  it("no-cookie request to each registered REST route and the SSE route: 401 with the fixed body", async () => {
    const { harness, routes } = await required();
    let checked = 0;
    for (const route of routes) {
      const key = `${route.method} ${route.url}`;
      if (route.method === "HEAD" || route.method === "OPTIONS" || PUBLIC_ROUTES.has(key)) continue;
      const response = await harness.request(route.method, concreteUrl(route.url), {
        ...(route.method === "GET" ? {} : { json: {} }),
      });
      expect(response.status, `boundary broken: ${key} answered without a session`).toBe(401);
      expect(errorOf(response).code).toBe(FIXED_401.code);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(15);
    expect(
      routes.some((route) => route.url.includes("/events")),
      "the SSE route must be among the checked routes",
    ).toBe(true);
    // P7-05: the notification list, both read routes and the live stream are default-deny too.
    for (const needed of [
      "GET /api/v1/notifications",
      "GET /api/v1/notifications/stream",
      "POST /api/v1/notifications/read-all",
      "POST /api/v1/notifications/:id/read",
    ]) {
      expect(
        routes.some((route) => `${route.method} ${route.url}` === needed),
        `${needed} must be a registered, checked route`,
      ).toBe(true);
    }
    // P6-04: every integration route (reads, switches and pin decisions) is default-deny too.
    for (const needed of [
      "GET /api/v1/integrations",
      "GET /api/v1/integrations/:id",
      "POST /api/v1/integrations/:id/enable",
      "POST /api/v1/integrations/:id/disable",
      "POST /api/v1/integrations/:id/tools/:toolId/enable",
      "POST /api/v1/integrations/:id/tools/:toolId/disable",
      "POST /api/v1/integrations/:id/pins/approve",
      "POST /api/v1/integrations/:id/pins/reject",
      "POST /api/v1/integrations/:id/pins/revoke",
    ]) {
      expect(
        routes.some((route) => `${route.method} ${route.url}` === needed),
        `${needed} must be a registered, checked route`,
      ).toBe(true);
    }
    // P7-09: the jobs dashboard (reads and the four actions) is default-deny too. There is no
    // create or edit route for a job or a schedule, so none is listed.
    for (const needed of [
      "GET /api/v1/jobs",
      "GET /api/v1/jobs/:id",
      "POST /api/v1/jobs/:id/cancel",
      "POST /api/v1/jobs/:id/retry",
      "GET /api/v1/schedules",
      "GET /api/v1/schedules/:id",
      "POST /api/v1/schedules/:id/pause",
      "POST /api/v1/schedules/:id/resume",
    ]) {
      expect(
        routes.some((route) => `${route.method} ${route.url}` === needed),
        `${needed} must be a registered, checked route`,
      ).toBe(true);
    }
    const notificationStream = harness.openNotificationStream();
    expect(
      (await notificationStream.head).status,
      "boundary broken: the notification stream served an anonymous client",
    ).toBe(401);
    const stream = harness.openEventStream("run_01ABCDEFGHJKMNPQRSTVWXYZ01");
    expect(
      (await stream.head).status,
      "boundary broken: the SSE route served an anonymous client",
    ).toBe(401);
  });

  it("a cookie session needs the CSRF header to mark notifications read, and may then do so", async () => {
    const { harness, clock } = await required();
    const { headers } = await pair(harness, clock);
    harness.notifications.service.notifyReminder("hello");
    const withoutHeader = { cookie: headers.cookie, origin: headers.origin };
    const refused = await harness.request("POST", "/api/v1/notifications/read-all", {
      headers: withoutHeader,
      json: {},
    });
    expect(refused.status).toBe(403);
    expect(harness.notifications.service.unreadCount()).toBe(1);
    const allowed = await harness.request("POST", "/api/v1/notifications/read-all", {
      headers,
      json: {},
    });
    expect(allowed.status).toBe(200);
    expect(harness.notifications.service.unreadCount()).toBe(0);
    const stream = harness.openNotificationStream(headers);
    expect((await stream.head).status).toBe(200);
    stream.abort();
  });

  it("an unknown path is protected too (default deny, no route-existence oracle)", async () => {
    const { harness } = await required();
    expect((await harness.request("GET", "/api/v1/not-a-route")).status).toBe(401);
    expect((await harness.request("DELETE", "/api/v1/auth/sessions")).status).toBe(401);
  });

  it("the public allowlist holds exactly health, readiness, auth status and pairing", () => {
    // /ready is public because the container HEALTHCHECK has no cookie; its body is the closed
    // readiness shape (ADR-0064). /system/status is NOT public and is covered by the 401 sweep.
    expect([...PUBLIC_ROUTES].sort(), "a new public route needs a security review").toEqual([
      "GET /api/v1/auth/status",
      "GET /api/v1/health",
      "GET /api/v1/ready",
      "HEAD /api/v1/health",
      "HEAD /api/v1/ready",
      "POST /api/v1/auth/pair",
    ]);
  });
});

describe("credentials that must not work", () => {
  it("expired (absolute lifetime) and idle-expired sessions are rejected on REST and SSE, with the same body as no cookie", async () => {
    const { harness, clock } = await required();
    const { headers } = await pair(harness, clock);
    const anonymous = errorOf(await harness.request("GET", "/api/v1/conversations"));
    expect((await harness.request("GET", "/api/v1/conversations", { headers })).status).toBe(200);

    clock.advance(8 * MS_PER_DAY); // idle for more than 7 days
    const idle = await harness.request("GET", "/api/v1/conversations", { headers });
    expect(errorOf(idle), "boundary broken: an idle session still worked").toEqual(anonymous);
    const stream = harness.openEventStream("run_01ABCDEFGHJKMNPQRSTVWXYZ01", headers);
    expect((await stream.head).status).toBe(401);
  });

  it("session kept busy past its absolute expiry is rejected", async () => {
    const { harness, clock } = await required();
    const { headers } = await pair(harness, clock);
    for (let i = 0; i < 6; i += 1) {
      clock.advance(6 * MS_PER_DAY);
      await harness.request("GET", "/api/v1/conversations", { headers });
    }
    const response = await harness.request("GET", "/api/v1/conversations", { headers });
    expect(response.status, "boundary broken: a session outlived its absolute lifetime").toBe(401);
  });

  it("revoked session (logout, then revokeAll) is rejected immediately, and its open event stream is closed", async () => {
    const { harness, clock } = await required();
    const { headers } = await pair(harness, clock);
    const bearer = await bearerOf(harness, headers);
    const auth = { authorization: `Bearer ${bearer}` };
    const created = await harness.request("POST", "/api/v1/conversations", {
      headers: auth,
      json: {},
    });
    const conversationId = (created.body as { id: string }).id;
    harness.provider.enqueue(stallingScript());
    const sent = await harness.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      headers: auth,
      json: { text: "hi" },
    });
    const { runId } = sent.body as { runId: string };
    const stream = harness.openEventStream(runId, auth);
    expect((await stream.head).status).toBe(200);

    harness.authStore.revokeAll();

    await stream.ended;
    expect(
      (await harness.request("GET", "/api/v1/conversations", { headers: auth })).status,
      "boundary broken: a revoked bearer still worked",
    ).toBe(401);
    expect((await harness.request("GET", "/api/v1/conversations", { headers })).status).toBe(401);
  });

  it("cross-kind credentials: a cookie token as Bearer, a bearer as cookie, and both together are all rejected", async () => {
    const { harness, clock } = await required();
    const { cookie, headers } = await pair(harness, clock);
    const bearer = await bearerOf(harness, headers);
    const cookieValue = cookie.split("=")[1] ?? "";
    const attempts: Record<string, string>[] = [
      { authorization: `Bearer ${cookieValue}` },
      { cookie: `anton_session=${bearer}` },
      { authorization: `Bearer ${bearer}`, cookie },
      { authorization: `Basic ${Buffer.from(`x:${bearer}`).toString("base64")}` },
      { authorization: "Bearer " },
    ];
    for (const attempt of attempts) {
      const response = await harness.request("GET", "/api/v1/conversations", { headers: attempt });
      expect(response.status, "boundary broken: a cross-kind credential was accepted").toBe(401);
      expect(errorOf(response).message).toBe(
        errorOf(await harness.request("GET", "/api/v1/conversations")).message,
      );
    }
  });

  it("a bearer session tries to mint another bearer or revoke the browser session: forbidden", async () => {
    const { harness, clock } = await required();
    const { headers } = await pair(harness, clock);
    const bearer = await bearerOf(harness, headers);
    const auth = { authorization: `Bearer ${bearer}` };
    const mint = await harness.request("POST", "/api/v1/auth/sessions", {
      headers: auth,
      json: { kind: "bearer", label: "more" },
    });
    expect(mint.status).toBe(403);
    const web = harness.authStore.listActive().find((session) => session.kind === "web");
    const revoke = await harness.request("DELETE", `/api/v1/auth/sessions/${web?.id ?? ""}`, {
      headers: auth,
    });
    expect(revoke.status).toBe(403);
  });

  it("the setup token is single-use and a wrong or expired one is answered with one body", async () => {
    const { harness, clock } = await required();
    const token = setupToken(harness, clock);
    const wrong = await harness.request("POST", "/api/v1/auth/pair", {
      json: { token: "wrong-wrong-wrong" },
    });
    const ok = await harness.request("POST", "/api/v1/auth/pair", { json: { token } });
    const replay = await harness.request("POST", "/api/v1/auth/pair", { json: { token } });
    expect(wrong.status).toBe(401);
    expect(ok.status).toBe(200);
    expect(replay.status, "boundary broken: a setup token paired twice").toBe(404);
  });
});

describe("CSRF on cookie-authenticated writes", () => {
  it("cross-site POST, form POST, missing client header and missing Origin are all blocked; a proper one works", async () => {
    const { harness, clock } = await required();
    const { cookie } = await pair(harness, clock);
    const post = (headers: Record<string, string>) =>
      harness.request("POST", "/api/v1/conversations", { headers, json: {} });

    expect((await post({ cookie, origin: harness.origin })).status).toBe(403);
    expect((await post({ cookie, ...CSRF })).status).toBe(403);
    expect((await post({ cookie, ...CSRF, origin: "https://evil.example" })).status).toBe(403);
    const form = await harness.request("POST", "/api/v1/conversations", {
      headers: { cookie, origin: harness.origin },
      rawBody: "title=x",
      contentType: "application/x-www-form-urlencoded",
    });
    expect(form.status, "boundary broken: a cross-site form post was accepted").toBe(403);
    expect((await post({ cookie, origin: harness.origin, ...CSRF })).status).toBe(201);
  });

  it("a request with a foreign Host header is refused before authentication (DNS rebinding)", async () => {
    const { harness } = await required();
    const response = await harness.request("GET", "/api/v1/health", {
      headers: { host: "evil.example" },
    });
    expect(response.status).toBe(403);
  });
});

describe("startup refuses an unsafe exposure", () => {
  function configError(env: Record<string, string>): ConfigError {
    try {
      loadConfig(env);
    } catch (error) {
      if (error instanceof ConfigError) return error;
      throw error;
    }
    throw new Error("loadConfig accepted an unsafe configuration");
  }

  it("non-loopback host with localhost-dev auth: refused (ANTON_HOST)", () => {
    const error = configError({
      ANTON_HOST: "0.0.0.0",
      ANTON_AUTH_MODE: "localhost-dev",
      ANTON_ALLOWED_ORIGINS: "https://anton.example.test",
    });
    expect(error.issues.map((issue) => issue.variable)).toEqual(["ANTON_HOST"]);
  });

  it("non-loopback host with no explicit auth mode (the default): refused", () => {
    expect(
      configError({ ANTON_HOST: "192.168.1.20" }).issues.map((issue) => issue.variable),
    ).toContain("ANTON_HOST");
  });

  it("non-loopback host with required auth but no explicit origin allowlist: refused (ANTON_ALLOWED_ORIGINS)", () => {
    const error = configError({ ANTON_HOST: "0.0.0.0", ANTON_AUTH_MODE: "required" });
    expect(error.issues.map((issue) => issue.variable)).toEqual(["ANTON_ALLOWED_ORIGINS"]);
  });

  it("non-loopback host with required auth and a wildcard origin: refused", () => {
    const error = configError({
      ANTON_HOST: "0.0.0.0",
      ANTON_AUTH_MODE: "required",
      ANTON_ALLOWED_ORIGINS: "https://*.example.test",
    });
    expect(error.issues.map((issue) => issue.variable)).toContain("ANTON_ALLOWED_ORIGINS");
  });

  it("the default configuration binds loopback only, with localhost-dev auth and only loopback origins", () => {
    const config = loadConfig({});
    expect(
      ["127.0.0.1", "localhost", "::1"],
      "boundary broken: the default bind is not loopback",
    ).toContain(config.server.host);
    expect(config.auth).toMatchObject({ mode: "localhost-dev", remote: false });
    expect(
      config.allowedOrigins.every((origin) =>
        /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin),
      ),
      "boundary broken: a default origin is not loopback",
    ).toBe(true);
  });

  it("a non-loopback host with required auth and an exact origin is the only accepted exposure", () => {
    const config = loadConfig({
      ANTON_HOST: "0.0.0.0",
      ANTON_AUTH_MODE: "required",
      ANTON_ALLOWED_ORIGINS: "https://anton.example.test",
    });
    expect(config.auth).toMatchObject({ mode: "required", remote: true, cookieSecure: true });
  });
});
