import { describe, expect, it } from "vitest";
import { useApiHarness } from "../api/api-test-harness.js";
import type { ApiHarness } from "../api/api-test-harness.js";
import { announceSetupToken, SETUP_TOKEN_LINE_PREFIX } from "../auth/setup-token.js";

// Remote access (P10-04, ADR-0062): the server is reached through an HTTPS front on a tailnet
// name. The socket here stays on loopback, the test sets the Host and Origin a browser would
// send. Boundary: no session, no access, and a revoked or foreign request gets nothing.

const REMOTE_HOST = "anton-host.example-tailnet.ts.net";
const REMOTE_ORIGIN = `https://${REMOTE_HOST}`;
const CSRF = { "x-anton-client": "web" };
const REMOTE = { host: REMOTE_HOST, origin: REMOTE_ORIGIN };
const SECURE_COOKIE = "__Host-anton_session";

const clock = { now: () => new Date("2026-06-01T10:00:00.000Z") };
const start = useApiHarness();

async function remote() {
  return start({ auth: { clock }, remote: { origins: [REMOTE_ORIGIN] } });
}

async function pairRemotely(harness: ApiHarness) {
  const shown: string[] = [];
  announceSetupToken({ store: harness.authStore, clock, show: (line) => shown.push(line) });
  const token = (shown.at(-1) ?? "").slice(SETUP_TOKEN_LINE_PREFIX.length).split(" ")[0] ?? "";
  const response = await harness.request("POST", "/api/v1/auth/pair", {
    json: { token, label: "phone" },
    headers: { ...REMOTE, ...CSRF },
  });
  const header = response.headers["set-cookie"];
  const setCookie = (Array.isArray(header) ? header[0] : header) ?? "";
  return { response, setCookie, cookie: setCookie.split(";")[0] ?? "" };
}

describe("remote access over the private HTTPS name", () => {
  it("remote host: an anonymous request is rejected with 401, and so are the API, the SSE route and an unknown path", async () => {
    const harness = await remote();
    const headers = { host: REMOTE_HOST, origin: REMOTE_ORIGIN };
    for (const path of ["/api/v1/conversations", "/api/v1/not-a-route", "/api/v1/approvals"]) {
      const response = await harness.request("GET", path, { headers });
      expect(response.status, `boundary broken: ${path} answered an anonymous remote client`).toBe(
        401,
      );
    }
    const stream = harness.openEventStream("run_01ABCDEFGHJKMNPQRSTVWXYZ01", headers);
    expect((await stream.head).status).toBe(401);
    expect((await harness.request("GET", "/api/v1/health", { headers })).status).toBe(200);
  });

  it("remote host: an unlisted Host or Origin never reaches authentication (403, not even a login attempt)", async () => {
    const harness = await remote();
    const attempts = [
      { host: "evil.example.test", origin: REMOTE_ORIGIN },
      { host: REMOTE_HOST, origin: "https://evil.example.test" },
      { host: REMOTE_HOST, origin: `http://${REMOTE_HOST}` }, // plain http is not the listed origin
      { host: "100.64.0.7:3000" }, // the raw tailnet address is not a listed name
    ];
    for (const headers of attempts) {
      const response = await harness.request("GET", "/api/v1/conversations", { headers });
      expect(response.status, "boundary broken: a foreign Host or Origin was accepted").toBe(403);
    }
  });

  it("remote pairing sets the Secure __Host- cookie, which then works", async () => {
    const harness = await remote();
    const { response, setCookie, cookie } = await pairRemotely(harness);
    expect(response.status).toBe(200);
    expect(setCookie).toContain(`${SECURE_COOKIE}=`);
    expect(setCookie).toMatch(/;\s*Secure/);
    expect(setCookie).toMatch(/;\s*HttpOnly/);
    expect(setCookie).toMatch(/;\s*SameSite=Strict/);
    expect(setCookie).not.toMatch(/Domain=/i);

    const ok = await harness.request("GET", "/api/v1/conversations", {
      headers: { ...REMOTE, cookie },
    });
    expect(ok.status).toBe(200);
  });

  it("remote host: a revoked session is rejected immediately, and a write without the CSRF header is refused", async () => {
    const harness = await remote();
    const { cookie } = await pairRemotely(harness);
    const headers = { ...REMOTE, cookie, ...CSRF };
    expect((await harness.request("GET", "/api/v1/conversations", { headers })).status).toBe(200);

    const noCsrf = await harness.request("POST", "/api/v1/conversations", {
      json: {},
      headers: { ...REMOTE, cookie },
    });
    expect(noCsrf.status, "boundary broken: a cookie write needs the client header").toBe(403);

    harness.authStore.revokeAll();

    const revoked = await harness.request("GET", "/api/v1/conversations", { headers });
    expect(revoked.status, "boundary broken: a revoked session still worked remotely").toBe(401);
    const stream = harness.openEventStream("run_01ABCDEFGHJKMNPQRSTVWXYZ01", headers);
    expect((await stream.head).status).toBe(401);
  });
});
