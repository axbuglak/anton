# P4-11 — Semantic search (measure first)

**Phase:** 4 · **Depends on:** P4-08 · **Size:** L

## Goal
Add embedding-based retrieval only if measurements show FTS misses real queries. The spec asks for evidence before adding the cost.

## Scope
1. **Measure:** extend the P4-08 eval set with paraphrased and cross-language queries (German, Ukrainian, English, mixed). Record FTS hit@k as the baseline.
2. **Evaluate models:** compare a few small multilingual embedding models on quality, speed and memory on the Mac, and estimate for the target Linux host. Save the results.
3. **Decide:** write an ADR. Proceed only if semantic search improves hit@k meaningfully for acceptable cost.
4. **Implement (if approved):** embeddings stored in SQLite, brute-force cosine search while the dataset is small. A hybrid ranker merges FTS and vector results with a simple, explainable rule (e.g. reciprocal rank fusion).

## Out of scope
A vector database or a SQLite vector extension. Revisit only after benchmarks show a latency problem.

## Design
- `EmbeddingProvider` interface (**Strategy**), so a local model or an API model can be swapped. The embedding model is configured separately from the chat model (spec §5.7).
- Embeddings are derived data, keyed by chunk hash and model ID. A model change triggers a rebuild.
- Indexing embeddings runs as a background step and never blocks note search.

## Tasks
- [ ] Extend the eval set and record the baseline.
- [ ] Model comparison script and results doc.
- [ ] ADR with a go or no-go decision.
- [ ] If go: provider, storage, hybrid ranker, rebuild command, tests, re-run the eval.

## Acceptance criteria
- A documented decision backed by numbers.
- If implemented: hit@k improves on the eval set, the rebuild is deterministic, and idle RAM and CPU stay within the budget recorded in the ADR.

## Verification
Re-run the eval script before and after.

Spec refs: §4.4, §7.6, §17.3, NFR-006.
