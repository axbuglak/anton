import { describe, expect, it } from "vitest";
import { parseRoute, routePath } from "./route.js";
import type { AppRoute } from "./route.js";

const ID = "conv_ABC123def456";
const NOT_FOUND: AppRoute = { kind: "not_found" };

describe("parseRoute", () => {
  it("maps /memory (with or without a trailing slash) to the knowledge area", () => {
    expect(parseRoute("/memory", "/")).toEqual({ kind: "memory" });
    expect(parseRoute("/sessions", "/")).toEqual({ kind: "sessions" });
    expect(parseRoute("/memory/", "/")).toEqual({ kind: "memory" });
    expect(parseRoute("/anton/memory", "/anton/")).toEqual({ kind: "memory" });
  });

  it("maps /tasks to the Tasks view and back", () => {
    expect(parseRoute("/tasks", "/")).toEqual({ kind: "tasks" });
    expect(parseRoute("/tasks/", "/")).toEqual({ kind: "tasks" });
    expect(parseRoute("/tasks/x", "/")).toEqual(NOT_FOUND);
    expect(routePath({ kind: "tasks" }, "/anton/")).toBe("/anton/tasks");
  });

  it("maps /integrations to the settings page and back", () => {
    expect(parseRoute("/integrations", "/")).toEqual({ kind: "integrations" });
    expect(parseRoute("/integrations/", "/")).toEqual({ kind: "integrations" });
    expect(parseRoute("/integrations/x", "/")).toEqual(NOT_FOUND);
    expect(routePath({ kind: "integrations" }, "/anton/")).toBe("/anton/integrations");
  });

  it.each(["/memory/x", "/Memory", "/memory%2F", "//memory", "/memoryx"])(
    "maps %j to not_found",
    (pathname) => {
      expect(parseRoute(pathname, "/")).toEqual(NOT_FOUND);
    },
  );

  it.each(["/", ""])("maps %j to home", (pathname) => {
    expect(parseRoute(pathname, "/")).toEqual({ kind: "home" });
  });

  it("maps /c/:id with a valid id to a conversation", () => {
    expect(parseRoute(`/c/${ID}`, "/")).toEqual({ kind: "conversation", id: ID });
  });

  it("tolerates one trailing slash", () => {
    expect(parseRoute(`/c/${ID}/`, "/")).toEqual({ kind: "conversation", id: ID });
  });

  it.each([
    ["an unknown path", "/settings"],
    ["a bare /c", "/c"],
    ["a bare /c/", "/c/"],
    ["a wrong id prefix", "/c/run_ABC123"],
    ["an id with a bad character", "/c/conv_ab-c"],
    ["an empty id", "/c//"],
    ["extra segments", `/c/${ID}/extra`],
    ["two trailing slashes", `/c/${ID}//`],
    ["a doubled leading slash", `//c/${ID}`],
    ["a path without a leading slash", `c/${ID}`],
    ["an uppercase route prefix", `/C/${ID}`],
    ["an id longer than 64 characters", `/c/conv_${"a".repeat(65)}`],
  ])("maps %s to not_found", (_name, pathname) => {
    expect(parseRoute(pathname, "/")).toEqual(NOT_FOUND);
  });

  describe("percent-encoding", () => {
    // The pathname is matched as it is, never decoded: an encoded character is not part of an id.
    it("does not decode a percent-encoded id character", () => {
      expect(parseRoute("/c/conv_ab%63", "/")).toEqual(NOT_FOUND);
    });

    it("does not decode an encoded slash or an encoded prefix", () => {
      expect(parseRoute(`/c%2F${ID}`, "/")).toEqual(NOT_FOUND);
      expect(parseRoute(`/c/conv%5FABC`, "/")).toEqual(NOT_FOUND);
    });
  });

  describe("base path", () => {
    it.each(["/anton/", "/anton"])("strips %s", (basePath) => {
      expect(parseRoute("/anton/", basePath)).toEqual({ kind: "home" });
      expect(parseRoute("/anton", basePath)).toEqual({ kind: "home" });
      expect(parseRoute(`/anton/c/${ID}`, basePath)).toEqual({ kind: "conversation", id: ID });
    });

    it("rejects a path outside the base path", () => {
      expect(parseRoute("/", "/anton/")).toEqual(NOT_FOUND);
      expect(parseRoute(`/c/${ID}`, "/anton/")).toEqual(NOT_FOUND);
    });

    it("matches the base path on a segment boundary", () => {
      expect(parseRoute(`/antonx/c/${ID}`, "/anton/")).toEqual(NOT_FOUND);
    });
  });
});

describe("routePath", () => {
  it("builds the path of each route", () => {
    expect(routePath({ kind: "home" }, "/")).toBe("/");
    expect(routePath({ kind: "conversation", id: ID }, "/")).toBe(`/c/${ID}`);
  });

  it("builds the memory path, with the base path", () => {
    expect(routePath({ kind: "memory" }, "/")).toBe("/memory");
    expect(routePath({ kind: "memory" }, "/anton/")).toBe("/anton/memory");
  });

  it("maps not_found to the home path", () => {
    expect(routePath(NOT_FOUND, "/")).toBe("/");
    expect(routePath(NOT_FOUND, "/anton/")).toBe("/anton/");
  });

  it.each(["/anton/", "/anton"])("prefixes the base path %s", (basePath) => {
    expect(routePath({ kind: "home" }, basePath)).toBe("/anton/");
    expect(routePath({ kind: "conversation", id: ID }, basePath)).toBe(`/anton/c/${ID}`);
  });

  it.each<[string, AppRoute]>([
    ["home", { kind: "home" }],
    ["a conversation", { kind: "conversation", id: ID }],
  ])("is the inverse of parseRoute for %s", (_name, route) => {
    for (const basePath of ["/", "/anton/"]) {
      expect(parseRoute(routePath(route, basePath), basePath)).toEqual(route);
    }
  });
});

describe("approvals route", () => {
  it("maps /approvals both ways", () => {
    expect(parseRoute("/approvals", "/")).toEqual({ kind: "approvals" });
    expect(parseRoute("/approvals/x", "/")).toEqual({ kind: "not_found" });
    expect(routePath({ kind: "approvals" }, "/anton/")).toBe("/anton/approvals");
  });
});

describe("audit route", () => {
  it("maps /audit both ways", () => {
    expect(parseRoute("/audit", "/")).toEqual({ kind: "audit" });
    expect(parseRoute("/audit/", "/")).toEqual({ kind: "audit" });
    expect(parseRoute("/audit/x", "/")).toEqual({ kind: "not_found" });
    expect(routePath({ kind: "audit" }, "/")).toBe("/audit");
  });
});
