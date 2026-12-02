import { describe, expect, it } from "vitest";
import { readApiBaseUrl } from "./api-base-url.js";
import { ConfigError } from "./config-error.js";

const PAGE_ORIGIN = "http://127.0.0.1:5173";

const read = (value: string | undefined, pageOrigin: string | undefined = PAGE_ORIGIN): string =>
  readApiBaseUrl({ VITE_ANTON_API_BASE_URL: value }, pageOrigin);

describe("readApiBaseUrl", () => {
  it.each([undefined, "", "   "])("treats %j as same-origin", (value) => {
    expect(read(value)).toBe("");
  });

  it("accepts a value on the page origin", () => {
    expect(read(PAGE_ORIGIN)).toBe(PAGE_ORIGIN);
    expect(read("https://anton.example.test", "https://anton.example.test")).toBe(
      "https://anton.example.test",
    );
  });

  it("removes trailing slashes and keeps a path prefix", () => {
    expect(read(`${PAGE_ORIGIN}/`)).toBe(PAGE_ORIGIN);
    expect(read(`${PAGE_ORIGIN}/proxy//`)).toBe(`${PAGE_ORIGIN}/proxy`);
  });

  // The server sends no CORS headers (ADR-0016), so a cross-origin backend can never answer.
  it.each([
    "http://127.0.0.1:3000",
    "http://localhost:5173",
    "https://127.0.0.1:5173",
    "https://anton.example.test",
  ])("rejects the cross-origin value %j", (value) => {
    expect(() => read(value)).toThrow(ConfigError);
    expect(() => read(value)).toThrow(/same origin/);
  });

  // A page with an opaque origin reports the string "null", which no http(s) URL can equal.
  it("rejects any value on a page with an opaque origin, but accepts empty", () => {
    expect(() => read(PAGE_ORIGIN, "null")).toThrow(ConfigError);
    expect(read("", "null")).toBe("");
  });

  it("defaults the page origin to the current location", () => {
    const value = readApiBaseUrl({ VITE_ANTON_API_BASE_URL: globalThis.location.origin });
    expect(value).toBe(globalThis.location.origin);
  });

  // The client already adds /api/v1 to every path, so the prefix would be doubled.
  it.each(["/api/v1", "/api/v1/", "/api/v1/health"])(
    "rejects the path %j, which would double the /api/v1 prefix",
    (path) => {
      expect(() => read(`${PAGE_ORIGIN}${path}`)).toThrow(/\/api\/v1/);
    },
  );

  it("accepts a path that merely starts like the API prefix", () => {
    expect(read(`${PAGE_ORIGIN}/api/v10`)).toBe(`${PAGE_ORIGIN}/api/v10`);
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,x",
    "ftp://localhost",
    "/api",
    "localhost:3000",
    "not a url",
    `http://user:secret@${PAGE_ORIGIN.slice(7)}`,
    `http://:secret@${PAGE_ORIGIN.slice(7)}`,
    `${PAGE_ORIGIN}?token=1`,
    `${PAGE_ORIGIN}#frag`,
  ])("rejects %j", (value) => {
    expect(() => read(value)).toThrow(ConfigError);
  });

  it("never echoes the value in the error", () => {
    const secret = "topsecret";
    let message = "";
    try {
      read(`http://user:${secret}@127.0.0.1:5173`);
    } catch (error) {
      message = error instanceof Error ? error.message : "";
    }
    expect(message).toContain("VITE_ANTON_API_BASE_URL");
    expect(message).not.toContain(secret);
  });
});
