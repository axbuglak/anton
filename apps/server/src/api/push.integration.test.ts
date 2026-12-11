import { randomBytes, createECDH } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { announceSetupToken, SETUP_TOKEN_LINE_PREFIX } from "../auth/setup-token.js";
import { ApiHarness, expectApiError } from "./api-test-harness.js";

const CSRF = { "x-anton-client": "web" };
const harnesses: ApiHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

function keys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
}
const sub = (endpoint: string) => ({ endpoint, keys: keys() });

async function start() {
  const clock = { now: () => new Date() };
  const harness = await ApiHarness.start({ push: true, auth: { clock } });
  harnesses.push(harness);
  return { harness, clock };
}

async function pairSession(harness: ApiHarness, clock: { now(): Date }) {
  const shown: string[] = [];
  announceSetupToken({ store: harness.authStore, clock, show: (line) => shown.push(line) });
  const token = (shown.at(-1) ?? "").slice(SETUP_TOKEN_LINE_PREFIX.length).split(" ")[0] ?? "";
  const response = await harness.request("POST", "/api/v1/auth/pair", {
    json: { token, label: "phone" },
    headers: { origin: harness.origin, ...CSRF },
  });
  const header = response.headers["set-cookie"];
  const cookie = ((Array.isArray(header) ? header[0] : header) ?? "").split(";")[0] ?? "";
  const body = response.body as { session: { id: string } };
  return { sessionId: body.session.id, headers: { cookie, origin: harness.origin, ...CSRF } };
}

describe("push routes", () => {
  it("need a session, and a cookie session needs the CSRF header", async () => {
    const { harness, clock } = await start();
    expect((await harness.request("GET", "/api/v1/push/config")).status).toBe(401);
    expect((await harness.request("POST", "/api/v1/push/subscriptions", { json: {} })).status).toBe(
      401,
    );
    const { headers } = await pairSession(harness, clock);
    const noCsrf = { cookie: headers.cookie, origin: headers.origin };
    const refused = await harness.request("POST", "/api/v1/push/subscriptions", {
      headers: noCsrf,
      json: sub("https://fcm.googleapis.com/send/abc"),
    });
    expect(refused.status).toBe(403);
  });

  it("config returns the public key only", async () => {
    const { harness, clock } = await start();
    const { headers } = await pairSession(harness, clock);
    const response = await harness.request("GET", "/api/v1/push/config", { headers });
    expect(response.status).toBe(200);
    const body = response.body as { enabled: boolean; publicKey: string };
    expect(body.enabled).toBe(true);
    expect(Object.keys(body).sort()).toEqual(["enabled", "publicKey"]);
    expect(body.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
  });

  it("registers a device, refreshes the same endpoint, and removes it", async () => {
    const { harness, clock } = await start();
    const { headers, sessionId } = await pairSession(harness, clock);
    const endpoint = "https://fcm.googleapis.com/send/abc";
    const created = await harness.request("POST", "/api/v1/push/subscriptions", {
      headers,
      json: sub(endpoint),
    });
    expect(created.status).toBe(201);
    const id = (created.body as { id: string }).id;
    expect(harness.push.store.get(id)?.sessionId).toBe(sessionId);
    const again = await harness.request("POST", "/api/v1/push/subscriptions", {
      headers,
      json: sub(endpoint),
    });
    expect(again.status).toBe(200);
    expect((again.body as { id: string }).id).toBe(id);
    const removed = await harness.request("DELETE", `/api/v1/push/subscriptions/${id}`, {
      headers,
    });
    expect(removed.status).toBe(200);
    expect(harness.push.store.get(id)).toBeNull();
    expectApiError(
      await harness.request("DELETE", `/api/v1/push/subscriptions/${id}`, { headers }),
      404,
      "not_found",
    );
  });

  it("refuses unsafe endpoints with a fixed message that never echoes the URL", async () => {
    const { harness, clock } = await start();
    const { headers } = await pairSession(harness, clock);
    for (const endpoint of [
      "http://fcm.googleapis.com/send/abc",
      "https://169.254.169.254/latest/meta-data",
      "https://127.0.0.1/x",
      "https://[::1]/x",
      "https://localhost/x",
      "https://user:pw@fcm.googleapis.com/x",
      "https://push.attacker.example/x",
      `https://fcm.googleapis.com/${"a".repeat(1100)}`,
    ]) {
      const response = await harness.request("POST", "/api/v1/push/subscriptions", {
        headers,
        json: sub(endpoint),
      });
      expect([400]).toContain(response.status);
      expect(response.text).not.toContain("169.254");
      expect(response.text).not.toContain("attacker");
    }
    expect(harness.push.store.listActive()).toHaveLength(0);
  });

  it("validates the body shape and rate limits registrations", async () => {
    const { harness, clock } = await start();
    const { headers } = await pairSession(harness, clock);
    const bad = await harness.request("POST", "/api/v1/push/subscriptions", {
      headers,
      json: { endpoint: "https://fcm.googleapis.com/send/a", keys: { p256dh: "x", auth: "y" } },
    });
    expectApiError(bad, 400, "validation_failed");
    // The failed request above used one of the ten registrations allowed per minute.
    for (let n = 0; n < 9; n += 1) {
      const ok = await harness.request("POST", "/api/v1/push/subscriptions", {
        headers,
        json: sub(`https://fcm.googleapis.com/send/${String(n)}`),
      });
      expect(ok.status).toBe(201);
    }
    const limited = await harness.request("POST", "/api/v1/push/subscriptions", {
      headers,
      json: sub("https://fcm.googleapis.com/send/over"),
    });
    expectApiError(limited, 429, "too_many_requests");
    expect(limited.headers["retry-after"]).toBeDefined();
    expect(harness.push.store.listActive()).toHaveLength(9);
  });

  it("another session cannot remove a device, and signing out removes it", async () => {
    const { harness, clock } = await start();
    const first = await pairSession(harness, clock);
    const created = await harness.request("POST", "/api/v1/push/subscriptions", {
      headers: first.headers,
      json: sub("https://fcm.googleapis.com/send/abc"),
    });
    const id = (created.body as { id: string }).id;
    // A second (bearer) session made by the first.
    const minted = await harness.request("POST", "/api/v1/auth/sessions", {
      headers: first.headers,
      json: { kind: "bearer", label: "other" },
    });
    const token = (minted.body as { token: string }).token;
    const foreign = await harness.request("DELETE", `/api/v1/push/subscriptions/${id}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(foreign.status).toBe(404);
    expect(harness.push.store.get(id)).not.toBeNull();
    // Sign out of the owning session: the device is gone.
    const out = await harness.request("POST", "/api/v1/auth/logout", {
      headers: first.headers,
      json: {},
    });
    expect(out.status).toBe(200);
    expect(harness.push.store.get(id)).toBeNull();
  });

  it("revoking from the Sessions list removes the device too", async () => {
    const { harness, clock } = await start();
    const first = await pairSession(harness, clock);
    const minted = await harness.request("POST", "/api/v1/auth/sessions", {
      headers: first.headers,
      json: { kind: "bearer", label: "phone" },
    });
    const body = minted.body as { token: string; session: { id: string } };
    const bearer = { authorization: `Bearer ${body.token}` };
    const created = await harness.request("POST", "/api/v1/push/subscriptions", {
      headers: bearer,
      json: sub("https://fcm.googleapis.com/send/phone"),
    });
    expect(created.status).toBe(201);
    const id = (created.body as { id: string }).id;
    const revoked = await harness.request("DELETE", `/api/v1/auth/sessions/${body.session.id}`, {
      headers: first.headers,
    });
    expect(revoked.status).toBe(200);
    expect(harness.push.store.get(id)).toBeNull();
  });

  it("accepts only the canonical endpoint spelling (no second row, 400 not 500)", async () => {
    const { harness, clock } = await start();
    const { headers } = await pairSession(harness, clock);
    const ok = await harness.request("POST", "/api/v1/push/subscriptions", {
      headers,
      json: sub("https://fcm.googleapis.com/send/abc"),
    });
    expect(ok.status).toBe(201);
    for (const spelling of [
      "https://fcm.googleapis.com:443/send/abc",
      "HTTPS://fcm.googleapis.com/send/abc",
      "https://FCM.googleapis.com/send/abc",
      " https://fcm.googleapis.com/send/abc",
      "https://fcm.googleapis.com/send/abc\n",
      "https://fcm.goog\tleapis.com/send/abc",
      "https://fcm.googleapis.com/send/a bc",
    ]) {
      const response = await harness.request("POST", "/api/v1/push/subscriptions", {
        headers,
        json: sub(spelling),
      });
      expectApiError(response, 400, "push_endpoint_refused");
    }
    expect(harness.push.store.listActive()).toHaveLength(1);
  });

  it("a second session cannot take over a registered endpoint (409)", async () => {
    const { harness, clock } = await start();
    const first = await pairSession(harness, clock);
    const endpoint = "https://fcm.googleapis.com/send/abc";
    await harness.request("POST", "/api/v1/push/subscriptions", {
      headers: first.headers,
      json: sub(endpoint),
    });
    const minted = await harness.request("POST", "/api/v1/auth/sessions", {
      headers: first.headers,
      json: { kind: "bearer", label: "other" },
    });
    const token = (minted.body as { token: string }).token;
    const taken = await harness.request("POST", "/api/v1/push/subscriptions", {
      headers: { authorization: `Bearer ${token}` },
      json: sub(endpoint),
    });
    expectApiError(taken, 409, "push_endpoint_in_use");
  });

  it("the registration rate limit is per session", async () => {
    const { harness, clock } = await start();
    const first = await pairSession(harness, clock);
    for (let n = 0; n < 11; n += 1) {
      await harness.request("POST", "/api/v1/push/subscriptions", {
        headers: first.headers,
        json: sub(`https://fcm.googleapis.com/send/${String(n)}`),
      });
    }
    const minted = await harness.request("POST", "/api/v1/auth/sessions", {
      headers: first.headers,
      json: { kind: "bearer", label: "other" },
    });
    const token = (minted.body as { token: string }).token;
    const other = await harness.request("POST", "/api/v1/push/subscriptions", {
      headers: { authorization: `Bearer ${token}` },
      json: sub("https://fcm.googleapis.com/send/other"),
    });
    expect(other.status).toBe(201);
  });
});
