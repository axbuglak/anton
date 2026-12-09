import { describe, expect, it } from "vitest";
import { EVAL_NOTES, EVAL_QUESTIONS } from "./eval-data.js";
import { runRetrievalEval } from "./run-retrieval-eval.js";

// Real temp disk and a real index, so the timeout is generous (the repo has had flakes under
// parallel load). There is no sleep: everything is awaited.
const TEST_TIMEOUT_MS = 60_000;

/**
 * The floor of hit@K on the synthetic set (ADR-0035). The measured value is 16 of 18 (88.9%): the
 * two misses are inflected forms without a shared stem ("recommended" against "recommend", Russian
 * case endings), which keyword search cannot bridge (P4-11 is the semantic follow-up). The floor
 * sits below the measured value so noise in the set does not fail the build, but a regression of
 * the query, the merge or the index does.
 */
const HIT_AT_K_FLOOR = 0.8;
const HIT_AT_1_FLOOR = 0.75;

describe("retrieval eval on the synthetic vault", { timeout: TEST_TIMEOUT_MS }, () => {
  it("keeps hit@K and hit@1 above their floors", async () => {
    const report = await runRetrievalEval({ maxItems: 5 });

    expect(report.total).toBe(EVAL_QUESTIONS.length);
    expect(report.hitAtK / report.total).toBeGreaterThanOrEqual(HIT_AT_K_FLOOR);
    expect(report.hitAt1 / report.total).toBeGreaterThanOrEqual(HIT_AT_1_FLOOR);
    expect(report.hitAt1).toBeLessThanOrEqual(report.hitAt3);
    expect(report.hitAt3).toBeLessThanOrEqual(report.hitAtK);
  });

  it("asks questions that do not name the note, and covers four languages", () => {
    const paths = new Set(EVAL_NOTES.map((note) => note.path));
    for (const entry of EVAL_QUESTIONS) {
      expect(paths.has(entry.expectedPath)).toBe(true);
      // Not the file name, and not the whole name as words either ("boiler service").
      const stem = (entry.expectedPath.split("/").pop() ?? "").replace(/\.md$/, "").toLowerCase();
      const question = entry.question.toLowerCase();
      expect(question).not.toContain(stem);
      expect(question).not.toContain(stem.replaceAll("-", " "));
    }
    expect(new Set(EVAL_QUESTIONS.map((entry) => entry.language))).toEqual(
      new Set(["en", "de", "ru", "uk"]),
    );
    expect(EVAL_QUESTIONS.length).toBeGreaterThanOrEqual(10);
    expect(EVAL_QUESTIONS.length).toBeLessThanOrEqual(20);
  });
});
