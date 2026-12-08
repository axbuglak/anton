import { describe, expect, it } from "vitest";
import { runAll } from "./start-server.js";

describe("runAll", () => {
  it("runs every step even when an earlier one throws or rejects, then rethrows the first failure", async () => {
    const ran: string[] = [];

    await expect(
      runAll([
        () => {
          ran.push("a");
          throw new Error("first");
        },
        () => {
          ran.push("b");
          return Promise.reject(new Error("second"));
        },
        () => {
          ran.push("c");
        },
      ]),
    ).rejects.toThrow("first");

    expect(ran).toEqual(["a", "b", "c"]);
  });

  it("resolves when nothing fails", async () => {
    await expect(runAll([() => undefined])).resolves.toBeUndefined();
  });
});
