import { userMessage } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { FakeProvider } from "../../../fake/fake-provider.js";
import type { ModelRequest } from "../../../contracts/index.js";
import { collect } from "../../../testing/conformance-helpers.js";
import { scriptForReply } from "../../../testing/fake-provider-factory.js";
import {
  BudgetedProvider,
  LiveBudgetExceededError,
  MAX_LIVE_OUTPUT_TOKENS,
  MAX_LIVE_REQUESTS,
  formatBudgetSummary,
} from "./budgeted-provider.js";

const request: ModelRequest = { messages: [userMessage("secret prompt text")] };
const reply = (costUsd?: number) =>
  scriptForReply({
    kind: "text",
    text: "secret answer text",
    usage: { inputTokens: 10, outputTokens: 5, ...(costUsd === undefined ? {} : { costUsd }) },
  });

function fakeWithReplies(count: number, costUsd?: number): FakeProvider {
  const fake = new FakeProvider();
  for (let index = 0; index < count; index += 1) {
    fake.enqueue(reply(costUsd));
  }
  return fake;
}

describe("BudgetedProvider", () => {
  it("clamps a missing or too large output limit and keeps a smaller one", async () => {
    const fake = fakeWithReplies(3);
    const budgeted = new BudgetedProvider(fake);

    await budgeted.generate(request);
    await budgeted.generate({ ...request, limits: { maxOutputTokens: 100_000 } });
    await budgeted.generate({ ...request, limits: { maxOutputTokens: 30 } });

    expect(fake.requests.map((sent) => sent.limits?.maxOutputTokens)).toEqual([
      MAX_LIVE_OUTPUT_TOKENS,
      MAX_LIVE_OUTPUT_TOKENS,
      30,
    ]);
  });

  it("refuses the request after the limit, before sending it", async () => {
    const fake = fakeWithReplies(MAX_LIVE_REQUESTS + 1);
    const budgeted = new BudgetedProvider(fake);
    for (let sent = 0; sent < MAX_LIVE_REQUESTS; sent += 1) {
      await budgeted.generate(request);
    }

    await expect(budgeted.generate(request)).rejects.toBeInstanceOf(LiveBudgetExceededError);
    expect(fake.requests).toHaveLength(MAX_LIVE_REQUESTS);
  });

  it("counts a stream as one request and refuses a stream over the limit", async () => {
    const fake = fakeWithReplies(MAX_LIVE_REQUESTS);
    const budgeted = new BudgetedProvider(fake);
    for (let sent = 0; sent < MAX_LIVE_REQUESTS; sent += 1) {
      await collect(budgeted.stream(request));
    }

    await expect(collect(budgeted.stream(request))).rejects.toBeInstanceOf(LiveBudgetExceededError);
  });

  it("sums tokens and reported cost from generate and stream", async () => {
    const budgeted = new BudgetedProvider(fakeWithReplies(2, 0.5));

    await budgeted.generate(request);
    await collect(budgeted.stream(request));

    expect(budgeted.summary()).toEqual({
      requests: 2,
      inputTokens: 20,
      outputTokens: 10,
      costUsd: 1,
      costReports: 2,
    });
  });

  it("does not guess a cost when none is reported", async () => {
    const budgeted = new BudgetedProvider(fakeWithReplies(1));

    await budgeted.generate(request);

    expect(budgeted.summary()).toMatchObject({ costUsd: 0, costReports: 0 });
  });

  it("shares one budget with the providers made from it", async () => {
    const first = new BudgetedProvider(fakeWithReplies(1));
    const second = first.withProvider(fakeWithReplies(1));

    await first.generate(request);
    await second.generate(request);

    expect(first.summary().requests).toBe(2);
    expect(second.summary().inputTokens).toBe(20);
  });

  it("delegates the id and the capabilities", async () => {
    const fake = new FakeProvider({ id: "inner", capabilities: { streaming: false } });
    const budgeted = new BudgetedProvider(fake);

    expect(budgeted.id).toBe("inner");
    expect((await budgeted.getCapabilities()).streaming).toBe(false);
  });

  it("prints counts only", async () => {
    const budgeted = new BudgetedProvider(fakeWithReplies(1));
    await budgeted.generate(request);

    const block = formatBudgetSummary(budgeted.summary());

    expect(block).toContain(`requests: 1 of ${String(MAX_LIVE_REQUESTS)}`);
    expect(block).not.toContain("secret");
  });
});
