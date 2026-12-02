import { parseArgs } from "node:util";

export const DEFAULT_MAX_OUTPUT_TOKENS = 256;
export const MIN_MAX_OUTPUT_TOKENS = 1;
export const MAX_MAX_OUTPUT_TOKENS = 4096;

export interface AskArgs {
  readonly prompt: string;
  readonly stream: boolean;
  readonly maxOutputTokens: number;
}

export type ParsedAskArgs =
  | { readonly kind: "ask"; readonly args: AskArgs }
  | { readonly kind: "help" }
  | { readonly kind: "usage-error"; readonly message: string };

const WHOLE_NUMBER = /^\d+$/;

function usageError(message: string): ParsedAskArgs {
  return { kind: "usage-error", message };
}

/** Undefined means the text is not a whole number inside the allowed range. */
function parseMaxOutputTokens(text: string): number | undefined {
  if (!WHOLE_NUMBER.test(text)) {
    return undefined;
  }
  const value = Number(text);
  return value >= MIN_MAX_OUTPUT_TOKENS && value <= MAX_MAX_OUTPUT_TOKENS ? value : undefined;
}

/** Pure: turns argv (without node and the script path) into a typed result. Never throws on user input. */
export function parseAskArgs(argv: readonly string[]): ParsedAskArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        stream: { type: "boolean" },
        "max-output-tokens": { type: "string" },
        help: { type: "boolean" },
      },
    });
  } catch (error) {
    // parseArgs reports bad flags as TypeError, with a message that names only the flag.
    if (error instanceof TypeError) {
      return usageError(error.message);
    }
    throw error;
  }

  const { values, positionals } = parsed;
  if (values.help === true) {
    return { kind: "help" };
  }

  const [prompt, ...extraPositionals] = positionals;
  if (prompt === undefined || prompt.trim() === "") {
    return usageError("A non-empty prompt is required");
  }
  if (extraPositionals.length > 0) {
    return usageError("Only one prompt is accepted: put it in quotes");
  }

  const rawMaxTokens = values["max-output-tokens"];
  const maxOutputTokens =
    rawMaxTokens === undefined ? DEFAULT_MAX_OUTPUT_TOKENS : parseMaxOutputTokens(rawMaxTokens);
  if (maxOutputTokens === undefined) {
    return usageError(
      `--max-output-tokens must be a whole number from ${String(MIN_MAX_OUTPUT_TOKENS)} to ${String(MAX_MAX_OUTPUT_TOKENS)}`,
    );
  }

  return { kind: "ask", args: { prompt, stream: values.stream === true, maxOutputTokens } };
}
