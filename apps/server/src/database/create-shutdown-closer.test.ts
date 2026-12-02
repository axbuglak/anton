import { describe, expect, it, vi } from "vitest";
import { createShutdownCloser } from "./create-shutdown-closer.js";

function setup(appClose: () => Promise<unknown>) {
  const calls: string[] = [];
  const app = {
    close: vi.fn(async () => {
      calls.push("app");
      await appClose();
    }),
  };
  const database = {
    close: vi.fn(() => {
      calls.push("database");
    }),
  };
  return { calls, app, database, closer: createShutdownCloser(app, database) };
}

describe("createShutdownCloser", () => {
  it("closes the app first and the database second", async () => {
    const { closer, calls } = setup(() => Promise.resolve());

    await closer.close();

    expect(calls).toEqual(["app", "database"]);
  });

  it("still closes the database when the app fails to close, and rethrows", async () => {
    const failure = new Error("app close failed");
    const { closer, database } = setup(() => Promise.reject(failure));

    await expect(closer.close()).rejects.toBe(failure);
    expect(database.close).toHaveBeenCalledTimes(1);
  });
});
