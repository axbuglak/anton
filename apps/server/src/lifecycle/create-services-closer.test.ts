import { describe, expect, it, vi } from "vitest";
import { createShutdownCloser } from "../database/create-shutdown-closer.js";
import { createServicesCloser } from "./create-services-closer.js";

function setup(options: { appClose?: () => Promise<unknown> } = {}) {
  const calls: string[] = [];
  const app = {
    close: vi.fn(async () => {
      calls.push("http");
      await options.appClose?.();
    }),
  };
  const services = {
    shutdown: vi.fn(() => {
      calls.push("services");
      return Promise.resolve();
    }),
  };
  const database = {
    close: vi.fn(() => {
      calls.push("database");
    }),
  };
  const closer = createShutdownCloser(createServicesCloser(app, services), database);
  return { calls, services, database, closer };
}

describe("shutdown composition", () => {
  it("closes http, then the services, then the database", async () => {
    const { closer, calls } = setup();

    await closer.close();

    expect(calls).toEqual(["http", "services", "database"]);
  });

  it("still shuts the services down and closes the database when http fails to close", async () => {
    const failure = new Error("http close failed");
    const { closer, services, database } = setup({ appClose: () => Promise.reject(failure) });

    await expect(closer.close()).rejects.toBe(failure);
    expect(services.shutdown).toHaveBeenCalledTimes(1);
    expect(database.close).toHaveBeenCalledTimes(1);
  });

  it("still closes the database when the services fail to shut down", async () => {
    const failure = new Error("services shutdown failed");
    const { closer, services, database } = setup();
    services.shutdown.mockRejectedValueOnce(failure);

    await expect(closer.close()).rejects.toBe(failure);
    expect(database.close).toHaveBeenCalledTimes(1);
  });
});
