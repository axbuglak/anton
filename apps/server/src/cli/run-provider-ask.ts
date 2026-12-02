import {
  CancelledError,
  type GenerateOptions,
  type HttpClient,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@anton/model-providers";
import { ConfigError } from "../config/config-error.js";
import type { AppConfig, IbmGatewayEnvConfig, LogLevel } from "../config/app-config.js";
import { loadConfig, type EnvSource } from "../config/load-config.js";
import { createLogger } from "../logging/create-logger.js";
import { createModelProvider } from "../providers/create-model-provider.js";
import { createProviderCallLogger } from "../providers/log-provider-call.js";
import {
  formatFailure,
  formatSummary,
  maskSecrets,
  stripTerminalControls,
  USAGE_TEXT,
  type AskSummary,
} from "./format-ask-output.js";
import { parseAskArgs, type AskArgs } from "./parse-ask-args.js";

export const EXIT_OK = 0;
export const EXIT_PROVIDER_FAILURE = 1;
export const EXIT_USAGE_OR_CONFIG = 2;
// Shell convention for "terminated by SIGINT": 128 + 2.
export const EXIT_CANCELLED = 130;

const NO_RETRIES = 0;

export interface TextSink {
  write(text: string): void;
}

export interface ProviderAskOptions {
  /** Arguments after the script name. */
  readonly argv: readonly string[];
  readonly env: EnvSource;
  readonly io: {
    readonly stdout: TextSink;
    readonly stderr: TextSink;
    /** True when stdout is a terminal. Model text is then stripped of control characters. */
    readonly stdoutIsTty?: boolean;
  };
  /** Aborted by the entry point on Ctrl-C. */
  readonly signal?: AbortSignal;
  readonly dependencies?: {
    /** Tests inject a fake: the CLI never needs the network to be tested. */
    readonly http?: HttpClient;
    /** Milliseconds, monotonic. Tests inject a fake clock. */
    readonly now?: () => number;
  };
}

interface AskSession {
  readonly provider: ModelProvider;
  readonly model: string;
  readonly request: ModelRequest;
  readonly options: GenerateOptions;
  readonly now: () => number;
  /** The answer. Pipeable, so nothing else is ever written here. */
  readonly answer: TextSink;
  /** Everything that is not the answer. */
  readonly report: TextSink;
}

function writeLines(sink: TextSink, lines: readonly string[]): void {
  sink.write(`${lines.join("\n")}\n`);
}

// Best effort only: a key split across two stream deltas is not caught. The adapter never puts
// the key into any output, so this is a backstop, and a buffer here would delay the stream.
function maskedSink(sink: TextSink, secrets: readonly string[]): TextSink {
  return {
    write: (text) => {
      sink.write(maskSecrets(text, secrets));
    },
  };
}

/** Piped output stays byte-exact. Only a terminal needs protection from escape sequences. */
function terminalSafeSink(sink: TextSink, stdoutIsTty: boolean): TextSink {
  if (!stdoutIsTty) {
    return sink;
  }
  return {
    write: (text) => {
      sink.write(stripTerminalControls(text));
    },
  };
}

function buildRequest({ prompt, maxOutputTokens }: AskArgs): ModelRequest {
  return {
    messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
    limits: { maxOutputTokens },
  };
}

function reportSummary(session: AskSession, summary: Omit<AskSummary, "providerId" | "model">) {
  writeLines(
    session.report,
    formatSummary({ ...summary, providerId: session.provider.id, model: session.model }),
  );
}

async function generateAnswer(session: AskSession): Promise<number> {
  const started = session.now();
  const response = await session.provider.generate(session.request, session.options);
  const latencyMs = Math.round(session.now() - started);

  const text = response.message.content.map((part) => part.text).join("");
  session.answer.write(`${text}\n`);
  reportSummary(session, {
    finishReason: response.finishReason,
    latencyMs,
    usage: response.usage,
    timeToFirstDeltaMs: undefined,
    streamed: false,
  });
  return EXIT_OK;
}

async function streamAnswer(session: AskSession): Promise<number> {
  const started = session.now();
  let timeToFirstDeltaMs: number | undefined;
  let usage: ModelResponse["usage"] | undefined;

  for await (const event of session.provider.stream(session.request, session.options)) {
    switch (event.type) {
      case "text-delta":
        timeToFirstDeltaMs ??= Math.round(session.now() - started);
        session.answer.write(event.text);
        break;
      case "usage":
        usage = event.usage;
        break;
      case "error":
        // Same path as a failed `generate`: one place reports and maps errors.
        throw event.error;
      case "done":
        session.answer.write("\n");
        reportSummary(session, {
          finishReason: event.finishReason,
          latencyMs: Math.round(session.now() - started),
          usage,
          timeToFirstDeltaMs,
          streamed: true,
        });
        return EXIT_OK;
      case "tool-call-delta":
      case "tool-call-complete":
        // No tools are offered, so these are not expected. Ignored on purpose.
        break;
    }
  }

  // The provider contract promises a terminal event, so reaching here is a failure, not a success.
  return session.options.signal?.aborted === true
    ? reportCancelled(session.report)
    : reportIncompleteStream(session.report);
}

function reportCancelled(report: TextSink): number {
  writeLines(report, ["cancelled"]);
  return EXIT_CANCELLED;
}

function reportIncompleteStream(report: TextSink): number {
  writeLines(report, ["error: stream ended without a terminal event"]);
  return EXIT_PROVIDER_FAILURE;
}

function reportFailure(error: unknown, signal: AbortSignal | undefined, report: TextSink): number {
  if (error instanceof CancelledError || signal?.aborted === true) {
    return reportCancelled(report);
  }
  writeLines(report, formatFailure(error));
  return EXIT_PROVIDER_FAILURE;
}

type GatewaySetup =
  | { readonly ok: true; readonly gateway: IbmGatewayEnvConfig; readonly logLevel: LogLevel }
  | { readonly ok: false; readonly exitCode: number };

const NO_PROVIDER_HINT = [
  "error: no model provider selected",
  "Set MODEL_PROVIDER=ibm-gateway and the IBM_GATEWAY_* variables.",
];

function loadGatewaySetup(env: EnvSource, report: TextSink): GatewaySetup {
  let config: AppConfig;
  try {
    config = loadConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) {
      throw error;
    }
    // The message lists variable names and problems only, never values.
    writeLines(report, [error.message]);
    return { ok: false, exitCode: EXIT_USAGE_OR_CONFIG };
  }

  if (config.gateway.provider === undefined) {
    writeLines(report, NO_PROVIDER_HINT);
    return { ok: false, exitCode: EXIT_USAGE_OR_CONFIG };
  }
  return { ok: true, gateway: config.gateway, logLevel: config.logging.level };
}

/**
 * Thin consumer of the provider factory (P1-07): parses arguments, builds the configured
 * provider, asks once and reports. Returns the process exit code and never exits itself.
 */
export async function runProviderAsk(options: ProviderAskOptions): Promise<number> {
  const { argv, env, io, signal, dependencies = {} } = options;

  const parsed = parseAskArgs(argv);
  if (parsed.kind === "help") {
    writeLines(io.stdout, [USAGE_TEXT]);
    return EXIT_OK;
  }
  if (parsed.kind === "usage-error") {
    writeLines(io.stderr, [`error: ${parsed.message}`, "", USAGE_TEXT]);
    return EXIT_USAGE_OR_CONFIG;
  }

  const setup = loadGatewaySetup(env, io.stderr);
  if (!setup.ok) {
    return setup.exitCode;
  }
  const { gateway, logLevel } = setup;

  // Belt and braces: the logger and the adapter already keep the key out of their output.
  const secrets = [gateway.apiKey];
  const answer = terminalSafeSink(maskedSink(io.stdout, secrets), io.stdoutIsTty === true);
  const report = maskedSink(io.stderr, secrets);
  const logger = createLogger(
    { level: logLevel, secretValues: secrets },
    {
      write: (line) => {
        report.write(line);
      },
    },
  );
  // A smoke test shows the raw gateway behavior and never bills a retry behind the user's back.
  const provider = createModelProvider(
    { ...gateway, maxRetries: NO_RETRIES },
    {
      ...(dependencies.http === undefined ? {} : { http: dependencies.http }),
      onCall: createProviderCallLogger(logger),
    },
  );
  if (provider === undefined) {
    throw new Error("A provider is selected, so the factory must build one");
  }

  const session: AskSession = {
    provider,
    model: gateway.model,
    request: buildRequest(parsed.args),
    options: signal === undefined ? {} : { signal },
    now: dependencies.now ?? (() => performance.now()),
    answer,
    report,
  };

  try {
    return await (parsed.args.stream ? streamAnswer(session) : generateAnswer(session));
  } catch (error) {
    return reportFailure(error, signal, report);
  }
}
