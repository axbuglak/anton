import { createECDH, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestClock } from "../testing/test-support.js";
import { createWebPushSender, topicFor } from "./push-sender.js";
import { generateVapidKeyPair } from "./web-push-crypto.js";

const vapid = generateVapidKeyPair();
function target(endpoint = "https://fcm.googleapis.com/fcm/send/abc") {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint,
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
}

function senderWith(status: number | Error, cancelFails = false) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fake: typeof fetch = (input, init) => {
    calls.push({ url: input instanceof Request ? input.url : input.toString(), init: init ?? {} });
    if (status instanceof Error) return Promise.reject(status);
    const response = new Response(null, { status });
    if (cancelFails) {
      Object.defineProperty(response, "body", {
        value: { cancel: () => Promise.reject(new Error("cancel failed")) },
      });
    }
    return Promise.resolve(response);
  };
  const sender = createWebPushSender({
    vapidPublicKey: vapid.publicKey,
    vapidPrivateKey: vapid.privateKey,
    vapidSubject: "mailto:ops@example.invalid",
    clock: createTestClock(),
    fetch: fake,
  });
  return { sender, calls };
}
const OPTIONS = { ttlSeconds: 3600, topic: topicFor("reminder", "ntf_1") };

describe("web push sender (mock push service)", () => {
  it("POSTs an encrypted body with VAPID and the push headers, without following redirects", async () => {
    const { sender, calls } = senderWith(201);
    const result = await sender.send(target(), '{"kind":"reminder"}', OPTIONS);
    expect(result).toEqual({ status: "sent" });
    const call = calls[0];
    expect(call?.url).toBe("https://fcm.googleapis.com/fcm/send/abc");
    expect(call?.init.method).toBe("POST");
    expect(call?.init.redirect).toBe("manual");
    const headers = call?.init.headers as Record<string, string>;
    expect(headers["content-encoding"]).toBe("aes128gcm");
    expect(headers["authorization"]).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
    expect(headers["ttl"]).toBe("3600");
    expect(headers["topic"]).toHaveLength(32);
    const body = call?.init.body as Uint8Array;
    // Header 86 bytes + plaintext + delimiter + tag, and the plaintext is not visible.
    expect(body.length).toBe(86 + '{"kind":"reminder"}'.length + 1 + 16);
    expect(Buffer.from(body).toString("utf8")).not.toContain("reminder");
  });

  it.each([
    [404, "gone"],
    [410, "gone"],
    [429, "transient"],
    [500, "transient"],
    [503, "transient"],
    [400, "rejected"],
    [401, "rejected"],
    [403, "rejected"],
    [413, "rejected"],
  ])("maps HTTP %i to %s", async (status, expected) => {
    const { sender } = senderWith(status);
    expect((await sender.send(target(), "{}", OPTIONS)).status).toBe(expected);
  });

  it("a network failure is transient and the error text is dropped", async () => {
    const { sender } = senderWith(new Error("connect ECONNREFUSED secret-host"));
    const result = await sender.send(target(), "{}", OPTIONS);
    expect(result).toEqual({ status: "transient", code: "push_network" });
  });

  it("refuses a bad endpoint without any request, and bad keys as rejected", async () => {
    const { sender, calls } = senderWith(201);
    expect(await sender.send(target("https://169.254.169.254/x"), "{}", OPTIONS)).toEqual({
      status: "rejected",
      code: "push_endpoint_refused",
    });
    expect(await sender.send(target("http://fcm.googleapis.com/x"), "{}", OPTIONS)).toMatchObject({
      status: "rejected",
    });
    expect(calls).toHaveLength(0);
    expect(await sender.send({ ...target(), p256dh: "AAAA" }, "{}", OPTIONS)).toEqual({
      status: "rejected",
      code: "push_bad_keys",
    });
  });

  it("a failing body cancel after a 2xx is still sent, not transient", async () => {
    const { sender } = senderWith(201, true);
    expect(await sender.send(target(), "{}", OPTIONS)).toEqual({ status: "sent" });
  });
});
