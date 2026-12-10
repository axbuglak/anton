import { createDecipheriv, createECDH, createPublicKey, hkdfSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  PushCryptoError,
  base64urlDecode,
  base64urlEncode,
  createVapidAuthorization,
  derivePublicKey,
  encryptWebPushPayload,
  generateVapidKeyPair,
  padScalar,
} from "./web-push-crypto.js";

function must(bytes: Buffer | undefined): Buffer {
  if (bytes === undefined) throw new Error("bad base64url");
  return bytes;
}

describe("RFC 8291 encryption", () => {
  // Appendix A of RFC 8291: the published example message.
  it("reproduces the RFC 8291 appendix A example byte for byte", () => {
    const body = encryptWebPushPayload({
      plaintext: Buffer.from("When I grow up, I want to be a watermelon"),
      userAgentPublicKey:
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      authSecret: "BTBZMqHH6r4Tts7J_aSIgg",
      salt: must(base64urlDecode("DGv6ra1nlYgDCS1FRnbzlw")),
      senderPrivateKey: must(base64urlDecode("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw")),
    });
    expect(body.toString("base64url")).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("round-trips with a receiver that follows the RFC (random keys)", () => {
    const receiver = createECDH("prime256v1");
    receiver.generateKeys();
    const auth = Buffer.from("0123456789abcdef");
    const body = encryptWebPushPayload({
      plaintext: Buffer.from('{"kind":"reminder"}'),
      userAgentPublicKey: base64urlEncode(receiver.getPublicKey()),
      authSecret: base64urlEncode(auth),
    });
    const salt = body.subarray(0, 16);
    const idLen = body[20] ?? 0;
    const senderPublic = body.subarray(21, 21 + idLen);
    const cipherText = body.subarray(21 + idLen);
    const shared = receiver.computeSecret(senderPublic);
    const ikm = Buffer.from(
      hkdfSync(
        "sha256",
        shared,
        auth,
        Buffer.concat([Buffer.from("WebPush: info\0"), receiver.getPublicKey(), senderPublic]),
        32,
      ),
    );
    const key = Buffer.from(
      hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16),
    );
    const nonce = Buffer.from(
      hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12),
    );
    const decipher = createDecipheriv("aes-128-gcm", key, nonce);
    decipher.setAuthTag(cipherText.subarray(cipherText.length - 16));
    const plain = Buffer.concat([
      decipher.update(cipherText.subarray(0, cipherText.length - 16)),
      decipher.final(),
    ]);
    expect(plain.toString("utf8")).toBe('{"kind":"reminder"}\u0002');
  });

  it("refuses malformed keys and an oversized payload", () => {
    const good = generateVapidKeyPair().publicKey;
    const auth = base64urlEncode(Buffer.alloc(16));
    expect(() =>
      encryptWebPushPayload({
        plaintext: Buffer.from("x"),
        userAgentPublicKey: "AAAA",
        authSecret: auth,
      }),
    ).toThrow(PushCryptoError);
    expect(() =>
      encryptWebPushPayload({
        plaintext: Buffer.from("x"),
        userAgentPublicKey: good,
        authSecret: "AA",
      }),
    ).toThrow(PushCryptoError);
    expect(() =>
      encryptWebPushPayload({
        plaintext: Buffer.alloc(4000),
        userAgentPublicKey: good,
        authSecret: auth,
      }),
    ).toThrow(PushCryptoError);
  });
});

describe("VAPID", () => {
  it("makes a JWT that verifies with the public key", () => {
    const keys = generateVapidKeyPair();
    expect(derivePublicKey(keys.privateKey)).toBe(keys.publicKey);
    const header = createVapidAuthorization({
      ...keys,
      subject: "mailto:ops@example.invalid",
      audience: "https://fcm.googleapis.com",
      nowSeconds: 1_800_000_000,
    });
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
    expect(match).not.toBeNull();
    const [, head, claims, sig, k] = match ?? [];
    expect(k).toBe(keys.publicKey);
    expect(JSON.parse(Buffer.from(head ?? "", "base64url").toString())).toEqual({
      typ: "JWT",
      alg: "ES256",
    });
    expect(JSON.parse(Buffer.from(claims ?? "", "base64url").toString())).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: 1_800_000_000 + 12 * 3600,
      sub: "mailto:ops@example.invalid",
    });
    const pub = must(base64urlDecode(keys.publicKey));
    const publicKey = createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: pub.subarray(1, 33).toString("base64url"),
        y: pub.subarray(33).toString("base64url"),
      },
      format: "jwk",
    });
    expect(
      verify(
        "sha256",
        Buffer.from(`${head ?? ""}.${claims ?? ""}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        must(base64urlDecode(sig ?? "")),
      ),
    ).toBe(true);
  });

  it("refuses bad key material", () => {
    expect(() =>
      createVapidAuthorization({
        publicKey: "x",
        privateKey: "y",
        subject: "mailto:a@b.invalid",
        audience: "https://a.example",
        nowSeconds: 1,
      }),
    ).toThrow(PushCryptoError);
    expect(derivePublicKey("short")).toBeUndefined();
  });
});

describe("VAPID key generation", () => {
  it("pads a short private scalar to exactly 32 bytes", () => {
    const short = Buffer.from([1, 2, 3]);
    const padded = padScalar(short);
    expect(padded).toHaveLength(32);
    expect(padded.subarray(29)).toEqual(short);
    expect(padScalar(Buffer.alloc(32, 7))).toHaveLength(32);
  });

  it("every generated pair is 43 and 87 characters and derives back (2500 pairs)", () => {
    for (let n = 0; n < 2500; n += 1) {
      const keys = generateVapidKeyPair();
      expect(keys.privateKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(keys.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
      expect(derivePublicKey(keys.privateKey)).toBe(keys.publicKey);
    }
  });

  it("signs with a key whose scalar starts with a zero byte", () => {
    // d = 1 is a valid scalar with 31 leading zero bytes; its public key is the generator G.
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(Buffer.from([1]));
    const privateKey = base64urlEncode(padScalar(Buffer.from([1])));
    expect(privateKey).toHaveLength(43);
    expect(derivePublicKey(privateKey)).toBe(base64urlEncode(ecdh.getPublicKey()));
  });
});
