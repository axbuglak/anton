// Retrieval eval (P4-08, ADR-0035). Entry point only: it builds a synthetic vault and a temp
// database in the OS temp directory, indexes it, asks the keyword retriever the synthetic
// questions and prints hit@1, hit@3 and hit@K plus the misses. The eval set is synthetic and small:
// the numbers show regressions, they do not predict quality on a real vault.
//   pnpm retrieval:eval [maxItems]
import { runRetrievalEval } from "../retrieval-eval/run-retrieval-eval.js";
import { DEFAULT_RETRIEVAL_CONFIG } from "../config/app-config.js";

const requested = Number(process.argv[2] ?? DEFAULT_RETRIEVAL_CONFIG.maxItems);
if (!Number.isInteger(requested) || requested < 1 || requested > 10) {
  console.error("The item count must be an integer from 1 to 10.");
  process.exit(1);
}

const report = await runRetrievalEval({ maxItems: requested });
const percent = (count: number): string => `${((count / report.total) * 100).toFixed(1)}%`;
console.log(`questions: ${String(report.total)}  maxItems (K): ${String(report.maxItems)}`);
console.log(`hit@1: ${String(report.hitAt1)} (${percent(report.hitAt1)})`);
console.log(`hit@3: ${String(report.hitAt3)} (${percent(report.hitAt3)})`);
console.log(`hit@${String(report.maxItems)}: ${String(report.hitAtK)} (${percent(report.hitAtK)})`);
for (const result of report.results) {
  const mark = result.rank === null ? "MISS" : `rank ${String(result.rank)}`;
  console.log(`  [${result.language}] ${mark}  ${result.question}`);
}
if (report.misses.length > 0) {
  console.log(`misses: ${String(report.misses.length)}`);
}
