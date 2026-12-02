// @vitest-environment node
import { describe, expect, it } from "vitest";
import { resolveDevProxyTarget } from "./dev-proxy-target.ts";

describe("resolveDevProxyTarget", () => {
  it("defaults to the loopback address and port 3000", () => {
    expect(resolveDevProxyTarget({})).toBe("http://127.0.0.1:3000");
  });

  it.each(["", "   "])("treats an empty value %j as the default", (value) => {
    expect(resolveDevProxyTarget({ ANTON_PORT: value, ANTON_HOST: value })).toBe(
      "http://127.0.0.1:3000",
    );
  });

  it("uses ANTON_PORT and ANTON_HOST", () => {
    expect(resolveDevProxyTarget({ ANTON_PORT: "4100", ANTON_HOST: "localhost" })).toBe(
      "http://localhost:4100",
    );
  });

  it("brackets an IPv6 host", () => {
    expect(resolveDevProxyTarget({ ANTON_HOST: "::1" })).toBe("http://[::1]:3000");
  });

  it.each(["0", "65536", "abc", "30.5", "-1", "3000x"])("rejects port %j", (port) => {
    expect(() => resolveDevProxyTarget({ ANTON_PORT: port })).toThrow(/ANTON_PORT/);
  });

  it.each(["0.0.0.0", "192.168.1.5", "example.com", "[::1]"])("rejects host %j", (host) => {
    expect(() => resolveDevProxyTarget({ ANTON_HOST: host })).toThrow(/ANTON_HOST/);
  });

  it("does not echo the rejected value", () => {
    const message = (): string => {
      try {
        resolveDevProxyTarget({ ANTON_PORT: "secret-value" });
      } catch (error) {
        return error instanceof Error ? error.message : "";
      }
      return "";
    };

    expect(message()).toContain("ANTON_PORT");
    expect(message()).not.toContain("secret-value");
  });
});
