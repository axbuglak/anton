import { parseJson } from "./analyze.mjs";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Folds the fragments of one streamed tool call, keyed by the wire `index`, into one record. */
function collectToolCalls(chunks) {
  const calls = new Map();
  for (const chunk of chunks) {
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    for (const choice of choices) {
      const fragments = Array.isArray(choice?.delta?.tool_calls) ? choice.delta.tool_calls : [];
      for (const fragment of fragments.filter(isObject)) {
        const index = typeof fragment.index === "number" ? fragment.index : 0;
        const call = calls.get(index) ?? {
          index,
          id: undefined,
          name: undefined,
          fragments: 0,
          argumentsText: "",
        };
        call.id ??= typeof fragment.id === "string" && fragment.id !== "" ? fragment.id : undefined;
        call.name ??=
          typeof fragment.function?.name === "string" && fragment.function.name !== ""
            ? fragment.function.name
            : undefined;
        if (typeof fragment.function?.arguments === "string") {
          call.argumentsText += fragment.function.arguments;
        }
        call.fragments += 1;
        calls.set(index, call);
      }
    }
  }
  return [...calls.values()];
}

function collectFinishReasons(chunks) {
  return chunks
    .flatMap((chunk) => (Array.isArray(chunk.choices) ? chunk.choices : []))
    .map((choice) => choice?.finish_reason)
    .filter((reason) => typeof reason === "string");
}

function collectUsageChunks(chunks) {
  return chunks
    .filter((chunk) => isObject(chunk.usage))
    .map((chunk) => {
      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      return {
        usageKeys: Object.keys(chunk.usage),
        hasChoices: choices.length > 0,
        carriesFinishReason: choices.some((choice) => typeof choice?.finish_reason === "string"),
      };
    });
}

/**
 * Reads the shape of a raw SSE body. The body is untrusted data: it is only parsed as JSON and
 * inspected for fields, never evaluated or followed as an instruction.
 */
export function parseSseChunks(text) {
  const chunks = [];
  let doneSentinel = false;
  let unparsableLines = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice("data:".length).trim();
    if (payload === "[DONE]") {
      doneSentinel = true;
      continue;
    }
    const json = parseJson(payload);
    if (isObject(json)) {
      chunks.push(json);
    } else {
      unparsableLines += 1;
    }
  }
  return {
    chunkCount: chunks.length,
    doneSentinel,
    unparsableLines,
    toolCalls: collectToolCalls(chunks),
    finishReasons: collectFinishReasons(chunks),
    usageChunks: collectUsageChunks(chunks),
  };
}
