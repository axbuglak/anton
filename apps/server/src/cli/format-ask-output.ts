import {
  ProviderError,
  RateLimitError,
  type FinishReason,
  type ModelResponse,
} from "@anton/model-providers";
import { REDACTED } from "../logging/redaction.js";

type Usage = ModelResponse["usage"];

const COST_DECIMALS = 6;

export const USAGE_TEXT = [
  'Usage: pnpm provider:ask [options] "<prompt>"',
  "",
  "Sends one prompt to the configured model provider (MODEL_PROVIDER and IBM_GATEWAY_*).",
  "The answer goes to stdout. Provider, model, usage and latency go to stderr.",
  "",
  "Options:",
  "  --stream                  print the answer as it arrives",
  "  --max-output-tokens <n>   answer length limit, 1 to 4096 (default 256)",
  "  --help                    show this text",
].join("\n");

export interface AskSummary {
  readonly providerId: string;
  readonly model: string;
  readonly finishReason: FinishReason;
  readonly latencyMs: number;
  /** Absent when no usage event arrived, which is normal for streams. */
  readonly usage: Usage | undefined;
  /** Set only for streams that produced a text delta. */
  readonly timeToFirstDeltaMs: number | undefined;
  readonly streamed: boolean;
}

/** One `label: value` line per fact. Contains no URL, key, header or body. */
export function formatSummary(summary: AskSummary): string[] {
  const lines = [
    `provider: ${summary.providerId}`,
    `model: ${summary.model}`,
    `finish reason: ${summary.finishReason}`,
    `latency: ${String(summary.latencyMs)} ms`,
  ];
  if (summary.timeToFirstDeltaMs !== undefined) {
    lines.push(`time to first delta: ${String(summary.timeToFirstDeltaMs)} ms`);
  }
  lines.push(...formatUsage(summary.usage, summary.streamed));
  return lines;
}

function formatUsage(usage: Usage | undefined, streamed: boolean): string[] {
  if (usage === undefined) {
    return [streamed ? "usage: not reported on streams" : "usage: not reported"];
  }
  const lines = [
    `input tokens: ${String(usage.inputTokens)}`,
    `output tokens: ${String(usage.outputTokens)}`,
  ];
  if (usage.costUsd !== undefined) {
    lines.push(`cost: $${usage.costUsd.toFixed(COST_DECIMALS)}`);
  }
  return lines;
}

/**
 * Prints the adapter's fixed message and the class name only. A `cause` or any other property
 * of an unknown error can carry upstream text, so it is never read.
 */
export function formatFailure(error: unknown): string[] {
  if (error instanceof ProviderError) {
    return [
      `error: ${error.kind} retryable=${error.retryable ? "yes" : "no"}`,
      error.message,
      ...(error instanceof RateLimitError && error.retryAfterMs !== undefined
        ? [`retry after: ${String(error.retryAfterMs)} ms`]
        : []),
    ];
  }
  const className = error instanceof Error ? error.constructor.name : typeof error;
  return [`error: unexpected failure (${className})`];
}

/** Last line of defence: the key must not reach any output, whatever produced the text. */
export function maskSecrets(text: string, secrets: readonly string[]): string {
  return secrets.reduce(
    (masked, secret) => (secret === "" ? masked : masked.replaceAll(secret, REDACTED)),
    text,
  );
}

// C0 and C1 controls except \n and \t. One code point at a time, so no state is needed when an
// escape sequence is split across two stream deltas: its ESC is gone either way.
// eslint-disable-next-line no-control-regex -- matching control characters is the purpose
const TERMINAL_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Model text on a terminal must not drive the terminal (title, cursor, clipboard sequences). */
export function stripTerminalControls(text: string): string {
  return text.replace(TERMINAL_CONTROLS, "");
}
