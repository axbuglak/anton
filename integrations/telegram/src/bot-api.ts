import { z } from "zod";

// A thin client over the Telegram Bot API with the global `fetch` (no bot framework, no new
// dependency). The token sits in the request URL PATH, so nothing here may ever put a URL, a fetch
// error message or the API's `description` text into an error, a log line or a health report: a
// failure is one closed code and (for a 429) a retry delay. Every Bot API detail below that this
// build could not check against the live docs is listed in ADR-0057 as "needs re-verification".

export const BOT_API_BASE = "https://api.telegram.org";
const MAX_RESPONSE_CHARS = 4_000_000;
const REQUEST_SLACK_MS = 10_000;
const DEFAULT_CALL_TIMEOUT_MS = 15_000;
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 3_600;

export const BOT_API_ERROR_CODES = [
  "unauthorized",
  "forbidden",
  "rate_limited",
  "network",
  "timeout",
  "server_error",
  "conflict",
  "bad_request",
  "bad_response",
  "aborted",
] as const;
export type BotApiErrorCode = (typeof BOT_API_ERROR_CODES)[number];

/** Carries a closed code only. The message is fixed: it can never quote the URL or the token. */
export class TelegramApiError extends Error {
  readonly code: BotApiErrorCode;
  /** Set for `rate_limited`: how long Telegram asked us to wait. */
  readonly retryAfterSeconds: number | undefined;

  constructor(code: BotApiErrorCode, retryAfterSeconds?: number) {
    super(`The Telegram API call failed: ${code}.`);
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface InlineButton {
  readonly text: string;
  /** 1 to 64 bytes. Client-controlled when it comes back: untrusted. */
  readonly callbackData: string;
}

export interface InlineKeyboard {
  readonly rows: readonly (readonly InlineButton[])[];
}

export interface BotApi {
  /** Checks the token. Returns nothing: the bot's name is not needed and is not kept. */
  getMe(signal?: AbortSignal): Promise<void>;
  /** Raw, unvalidated update objects: the caller parses each one on its own. */
  getUpdates(request: {
    readonly offset: number | undefined;
    readonly limit: number;
    readonly timeoutSeconds: number;
    readonly signal: AbortSignal;
  }): Promise<readonly unknown[]>;
  /** Plain text only: no `parse_mode` is ever sent, so model output cannot inject markup. */
  sendMessage(request: {
    readonly chatId: number;
    readonly text: string;
    readonly keyboard?: InlineKeyboard;
    readonly signal?: AbortSignal;
  }): Promise<void>;
  /** Replaces the text and removes the inline keyboard. */
  editMessageText(request: {
    readonly chatId: number;
    readonly messageId: number;
    readonly text: string;
    readonly signal?: AbortSignal;
  }): Promise<void>;
  /** `text` is one of our own fixed phrases (shown to the user as a toast), never model output. */
  answerCallbackQuery(request: {
    readonly callbackQueryId: string;
    readonly text?: string;
    readonly signal?: AbortSignal;
  }): Promise<void>;
}

export interface BotApiOptions {
  readonly token: string;
  readonly fetch?: typeof fetch;
  readonly baseUrl?: string;
  readonly callTimeoutMs?: number;
}

const envelopeSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  parameters: z.object({ retry_after: z.number().optional() }).optional(),
});

function retryAfterOf(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return MIN_RETRY_AFTER_SECONDS;
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(MIN_RETRY_AFTER_SECONDS, Math.ceil(value)));
}

function codeForStatus(status: number): BotApiErrorCode {
  // Needs re-verification: a wrong or malformed token is documented as 401, and some paths answer 404.
  if (status === 401 || status === 404) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  return "bad_request";
}

export function createBotApi(options: BotApiOptions): BotApi {
  const doFetch = options.fetch ?? fetch;
  const base = (options.baseUrl ?? BOT_API_BASE).replace(/\/+$/, "");
  const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;

  async function call(
    method: string,
    body: Record<string, unknown>,
    parent: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<unknown> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = parent === undefined ? timeout : AbortSignal.any([parent, timeout]);
    let response: Response;
    try {
      // The URL holds the token: it is built here and goes nowhere but into `fetch`.
      response = await doFetch(`${base}/bot${options.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal,
      });
    } catch {
      // The error message of fetch can contain the URL, so it is never read.
      if (parent?.aborted === true) throw new TelegramApiError("aborted");
      throw new TelegramApiError(timeout.aborted ? "timeout" : "network");
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      if (parent?.aborted === true) throw new TelegramApiError("aborted");
      throw new TelegramApiError(timeout.aborted ? "timeout" : "network");
    }
    if (text.length > MAX_RESPONSE_CHARS) throw new TelegramApiError("bad_response");
    let envelope: z.infer<typeof envelopeSchema> | undefined;
    try {
      const parsed = envelopeSchema.safeParse(JSON.parse(text));
      envelope = parsed.success ? parsed.data : undefined;
    } catch {
      envelope = undefined;
    }
    if (response.ok && envelope?.ok === true) return envelope.result;
    if (!response.ok) {
      const code = codeForStatus(response.status);
      throw new TelegramApiError(
        code,
        code === "rate_limited" ? retryAfterOf(envelope?.parameters?.retry_after) : undefined,
      );
    }
    throw new TelegramApiError("bad_response");
  }

  return {
    async getMe(signal) {
      await call("getMe", {}, signal, callTimeoutMs);
    },
    async getUpdates(request) {
      const result = await call(
        "getUpdates",
        {
          ...(request.offset === undefined ? {} : { offset: request.offset }),
          limit: request.limit,
          timeout: request.timeoutSeconds,
          // Only what is handled: edits, channel posts, member changes and the like never arrive.
          allowed_updates: ["message", "callback_query"],
        },
        request.signal,
        request.timeoutSeconds * 1000 + REQUEST_SLACK_MS,
      );
      if (!Array.isArray(result)) throw new TelegramApiError("bad_response");
      return result as readonly unknown[];
    },
    async sendMessage(request) {
      await call(
        "sendMessage",
        {
          chat_id: request.chatId,
          text: request.text,
          link_preview_options: { is_disabled: true },
          ...(request.keyboard === undefined
            ? {}
            : {
                reply_markup: {
                  inline_keyboard: request.keyboard.rows.map((row) =>
                    row.map((button) => ({
                      text: button.text,
                      callback_data: button.callbackData,
                    })),
                  ),
                },
              }),
        },
        request.signal,
        callTimeoutMs,
      );
    },
    async editMessageText(request) {
      await call(
        "editMessageText",
        {
          chat_id: request.chatId,
          message_id: request.messageId,
          text: request.text,
          reply_markup: { inline_keyboard: [] },
          link_preview_options: { is_disabled: true },
        },
        request.signal,
        callTimeoutMs,
      );
    },
    async answerCallbackQuery(request) {
      await call(
        "answerCallbackQuery",
        {
          callback_query_id: request.callbackQueryId,
          ...(request.text === undefined ? {} : { text: request.text }),
        },
        request.signal,
        callTimeoutMs,
      );
    },
  };
}
