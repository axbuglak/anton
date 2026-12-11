import { describe, expect, it } from "vitest";
import {
  MAX_CALLBACK_DATA_BYTES,
  decodeApprovalCallback,
  deriveKeys,
  encodeApprovalCallback,
  hashSender,
  verifyApprovalCallback,
} from "./callback-data.js";

const keys = deriveKeys("123456789:AAExampleTokenValueForTestsOnly_0123456789");
const HASH = "ab".repeat(32);
const ID = "apr_01JABCDEFGHJKMNPQRSTVWXYZ0";

describe("approval callback data", () => {
  it("fits in 64 bytes for a ULID-sized approval id and round-trips", () => {
    const data = encodeApprovalCallback(keys.macKey, ID, "approve", HASH);
    expect(data).toBeDefined();
    expect(Buffer.byteLength(data ?? "", "utf8")).toBeLessThanOrEqual(MAX_CALLBACK_DATA_BYTES);
    const decoded = decodeApprovalCallback(data ?? "");
    expect(decoded).toMatchObject({ approvalId: ID, decision: "approve" });
    expect(decoded && verifyApprovalCallback(keys.macKey, decoded, HASH)).toBe(true);
  });

  it("carries no hash and no tool name", () => {
    const data = encodeApprovalCallback(keys.macKey, ID, "reject", HASH) ?? "";
    expect(data).not.toContain(HASH);
    expect(data.startsWith("a:")).toBe(true);
  });

  it("a changed stored hash, decision or approval id fails the MAC", () => {
    const data = encodeApprovalCallback(keys.macKey, ID, "approve", HASH) ?? "";
    const decoded = decodeApprovalCallback(data);
    if (decoded === undefined) throw new Error("decode failed");
    expect(verifyApprovalCallback(keys.macKey, decoded, "cd".repeat(32))).toBe(false);
    expect(verifyApprovalCallback(keys.macKey, { ...decoded, decision: "reject" }, HASH)).toBe(
      false,
    );
    expect(verifyApprovalCallback(keys.macKey, { ...decoded, approvalId: "apr_other" }, HASH)).toBe(
      false,
    );
    expect(
      verifyApprovalCallback(
        deriveKeys("999999999:AAOtherTokenValueForTestsOnly_999").macKey,
        decoded,
        HASH,
      ),
    ).toBe(false);
  });

  it("rejects anything that is not exactly the shape", () => {
    for (const bad of [
      "",
      "a:ABC:z:12345678",
      "a:ABC:y:1234567",
      "a:ABC:y:1234567g",
      "a:AB C:y:12345678",
      "x:ABC:y:12345678",
      `a:${"A".repeat(60)}:y:12345678`,
      "a:ABC:y:12345678\n",
      "a:ABC:y:12345678:extra",
    ]) {
      expect(decodeApprovalCallback(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("does not encode an id without the apr_ prefix or one that is too long", () => {
    expect(encodeApprovalCallback(keys.macKey, "run_123", "approve", HASH)).toBeUndefined();
    expect(
      encodeApprovalCallback(keys.macKey, `apr_${"A".repeat(60)}`, "approve", HASH),
    ).toBeUndefined();
  });
});

describe("hashSender", () => {
  it("is a stable 64 hex digest that does not contain the id", () => {
    const first = hashSender(keys.senderKey, 4242);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(first).toBe(hashSender(keys.senderKey, 4242));
    expect(first).not.toBe(hashSender(keys.senderKey, 4243));
    expect(first).not.toContain("4242");
  });
});
