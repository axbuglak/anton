import { FakeProvider } from "@anton/model-providers";
import type {
  FakeScript,
  GenerateOptions,
  ModelCapabilities,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from "@anton/model-providers";

// DEV ONLY. Lives under src/dev, which the production build excludes (tsconfig.build.json).

const CHUNK_DELAY_MS = 400;
const ANSWER_CHUNKS = [
  "This is ",
  "a scripted ",
  "answer from ",
  "the dev-only ",
  "fake model. ",
  "It streams ",
  "slowly so ",
  "you can cancel it.",
] as const;

/** A fixed multi-chunk answer with a pause before each chunk, so a cancel can land mid-stream. */
export function buildDevScript(chunkDelayMs: number = CHUNK_DELAY_MS): FakeScript {
  const steps: FakeScript[number][] = [];
  for (const text of ANSWER_CHUNKS) {
    steps.push({ type: "delay", ms: chunkDelayMs }, { type: "text-delta", text });
  }
  steps.push(
    { type: "usage", usage: { inputTokens: 1, outputTokens: ANSWER_CHUNKS.length } },
    { type: "done", finishReason: "stop" },
  );
  return steps;
}

/**
 * Decorator over `FakeProvider`: that fake plays each script once, but a dev server answers any
 * number of requests, so every request gets a fresh copy of the same script.
 */
export function createScriptedFakeProvider(script: FakeScript = buildDevScript()): ModelProvider {
  const fake = new FakeProvider({ id: "dev-fake" });
  return {
    id: fake.id,
    getCapabilities: (): Promise<ModelCapabilities> => fake.getCapabilities(),
    generate: (request: ModelRequest, options?: GenerateOptions): Promise<ModelResponse> =>
      fake.enqueue(script).generate(request, options),
    stream: (request: ModelRequest, options?: GenerateOptions): AsyncIterable<ModelStreamEvent> =>
      fake.enqueue(script).stream(request, options),
  };
}
