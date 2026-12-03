import { describe, expect, it } from "vitest";
import { DEFAULT_RUN_RESULT_BUDGET_CHARS } from "./contracts.js";
import { createResultBudget } from "./result-budget.js";

describe("createResultBudget", () => {
  it("starts at the default run budget", () => {
    expect(createResultBudget().remaining()).toBe(DEFAULT_RUN_RESULT_BUDGET_CHARS);
  });

  it("counts consumed characters", () => {
    const budget = createResultBudget(100);
    budget.consume(30);
    budget.consume(20);

    expect(budget.remaining()).toBe(50);
  });

  it("never goes below zero", () => {
    const budget = createResultBudget(10);
    budget.consume(25);

    expect(budget.remaining()).toBe(0);
  });

  it("ignores negative, NaN and infinite counts", () => {
    const budget = createResultBudget(10);
    budget.consume(-5);
    budget.consume(Number.NaN);
    budget.consume(Number.POSITIVE_INFINITY);

    expect(budget.remaining()).toBe(10);
  });

  it("rejects an invalid total", () => {
    expect(() => createResultBudget(-1)).toThrow(RangeError);
    expect(() => createResultBudget(1.5)).toThrow(RangeError);
  });

  it("allows a zero budget", () => {
    expect(createResultBudget(0).remaining()).toBe(0);
  });
});
