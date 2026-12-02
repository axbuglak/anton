import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { DevOnlyError, prepareDevEnv, REFUSED_IN_PRODUCTION } from "./prepare-dev-env.js";

const TEMP_DIRECTORY = join("/tmp", "anton-dev-test");

describe("prepareDevEnv", () => {
  it("refuses production with a fixed message", () => {
    expect(() => prepareDevEnv({ NODE_ENV: "production" })).toThrow(DevOnlyError);
    expect(() => prepareDevEnv({ NODE_ENV: "production" })).toThrow(REFUSED_IN_PRODUCTION);
  });

  it("points the database at a fresh temp file by default", () => {
    const env = prepareDevEnv({ ANTON_PORT: "4000" }, () => TEMP_DIRECTORY);

    expect(dirname(env["ANTON_DATABASE_PATH"] ?? "")).toBe(TEMP_DIRECTORY);
    expect(env["ANTON_PORT"]).toBe("4000");
  });

  it("keeps a database path the caller chose", () => {
    const env = prepareDevEnv({ ANTON_DATABASE_PATH: "/data/mine.sqlite" }, () => {
      throw new Error("must not create a temp directory");
    });

    expect(env["ANTON_DATABASE_PATH"]).toBe("/data/mine.sqlite");
  });

  it("treats a blank database path as unset", () => {
    const env = prepareDevEnv({ ANTON_DATABASE_PATH: "  " }, () => TEMP_DIRECTORY);

    expect(dirname(env["ANTON_DATABASE_PATH"] ?? "")).toBe(TEMP_DIRECTORY);
  });
});
