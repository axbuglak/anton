# P8-03 — STT provider interface and evaluation

**Phase:** 8 · **Depends on:** P1-01 · **Size:** M · **Needs from user:** sample recordings (languages are decided)

## Goal
Pick a speech-to-text engine using the user's real speech, behind an adapter so it can be replaced.

## Scope
- `SpeechToText` interface in `packages/voice`: `transcribe(audio, { languageHint? })` returns text, detected language, optional confidence and duration. Errors are normalized like provider errors.
- Candidates to evaluate (spec §11.5): a cloud STT API, a local Whisper-based engine, and optionally Home Assistant voice components later.
- Evaluation harness: a folder of the user's recorded samples (kept outside git) with reference transcripts. It measures word error rate per language (German, English, Ukrainian, mixed), latency, and CPU and RAM on the Mac. The Linux target is estimated or measured in P10-05.
- Record privacy implications per candidate: what leaves the machine.
- ADR with the choice and the reasoning. TTS stays out (spec §11.7).

## Required languages
German, English, Russian, Ukrainian (Ukrainian is "if possible", so it is evaluated but is not a hard requirement for choosing an engine). Russian and Ukrainian are easy to confuse, so the evaluation must include a confusion check between them, and mixed-language sentences. Update every "German, English, Ukrainian" mention in the evaluation to include Russian.

## Out of scope
The HTTP endpoint (P8-04), streaming STT.

## Design
- **Adapter** per engine behind the interface, with a fake adapter for tests. The STT model is a configuration entry separate from the chat model (spec §5.7).

## Tasks
- [ ] Ask the user for languages and about 20 short samples per language.
- [ ] Interface, fake adapter, two real adapters.
- [ ] Evaluation script and a results table in the docs.
- [ ] ADR with the decision.

## Acceptance criteria
- A measured comparison exists for every required language.
- The chosen engine is wrapped by an adapter that passes shared contract tests.

## Verification
Re-run the evaluation script and reproduce the table.

Spec refs: §11.5, §17.3, §5.7.
