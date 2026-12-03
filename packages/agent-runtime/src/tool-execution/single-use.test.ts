import { describe, expect, it } from "vitest";
import { SingleUseAlreadyTakenError, createSingleUse } from "./single-use.js";

describe("createSingleUse", () => {
  it("returns the value on the first take", () => {
    const value = { secret: "sk-test-abc" };

    expect(createSingleUse(value).take()).toBe(value);
  });

  it("throws a typed error with a fixed message on the second take", () => {
    const holder = createSingleUse({ secret: "sk-test-abc" });
    holder.take();

    expect(() => holder.take()).toThrow(SingleUseAlreadyTakenError);
    expect(() => holder.take()).toThrow("The single-use value was already taken.");
  });

  it("never puts the held value in the error", () => {
    const holder = createSingleUse({ secret: "sk-test-abc" });
    holder.take();

    try {
      holder.take();
    } catch (error) {
      expect(JSON.stringify(error)).not.toContain("sk-test-abc");
      expect((error as Error).message).not.toContain("sk-test-abc");
      expect((error as Error).name).toBe("SingleUseAlreadyTakenError");
    }
  });

  it("allows undefined and falsy values to be taken once", () => {
    const holder = createSingleUse<number | undefined>(undefined);

    expect(holder.take()).toBeUndefined();
    expect(() => holder.take()).toThrow(SingleUseAlreadyTakenError);
  });
});
