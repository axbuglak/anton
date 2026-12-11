// An in-process stand-in for the Telegram Bot API, for tests only (no network, no real token).
// It implements the few methods the integration uses with long-poll semantics: `getUpdates`
// confirms every update below `offset`, returns what is queued, and otherwise waits until an
// update is pushed or the request is aborted. Nothing here is imported by production code.

export interface FakeSentMessage {
  readonly chatId: number;
  readonly text: string;
  readonly messageId: number;
  readonly buttons: readonly { readonly text: string; readonly data: string }[];
  edited: boolean;
}

export interface FakeBotApi {
  readonly fetch: typeof fetch;
  /** Every URL requested, in order. They contain the token, as the real ones do. */
  readonly urls: string[];
  /** Method names called, in order. */
  readonly methods: string[];
  readonly sent: FakeSentMessage[];
  readonly answeredCallbacks: { readonly id: string; readonly text: string | undefined }[];
  /** Offsets the poller sent, in order (`undefined` for none). */
  readonly offsets: (number | undefined)[];
  /** Queues an update, as if Telegram received it. */
  push(update: Record<string, unknown>): void;
  /**
   * Delivers an element exactly once in the next batch, ignoring the offset: a misbehaving or
   * replaying server (a duplicate id, an id below the offset, a malformed element).
   */
  inject(update: Record<string, unknown>): void;
  /** Answers the next call of `method` with this HTTP status and body. */
  failNext(method: string, status: number, body?: Record<string, unknown>): void;
  /** Makes the next call of `method` fail at the network level. */
  networkErrorNext(method: string): void;
  /** Number of `getUpdates` requests currently open. */
  openPolls(): number;
  /** Resolves after the next `getUpdates` request has started. */
  nextPoll(): Promise<void>;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

export function createFakeBotApi(): FakeBotApi {
  const queue: Record<string, unknown>[] = [];
  const injected = new Set<unknown>();
  const urls: string[] = [];
  const methods: string[] = [];
  const sent: FakeSentMessage[] = [];
  const answeredCallbacks: { id: string; text: string | undefined }[] = [];
  const offsets: (number | undefined)[] = [];
  const failures = new Map<string, { status: number; body: Record<string, unknown> }[]>();
  const networkErrors = new Map<string, number>();
  const waiters: (() => void)[] = [];
  const pollWatchers: (() => void)[] = [];
  let open = 0;
  let nextMessageId = 100;

  const wake = (): void => {
    for (const waiter of waiters.splice(0)) waiter();
  };

  async function getUpdates(
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const offset = typeof body["offset"] === "number" ? body["offset"] : undefined;
    offsets.push(offset);
    for (const watcher of pollWatchers.splice(0)) watcher();
    open += 1;
    try {
      for (;;) {
        // Telegram forgets what is below the offset: it was confirmed.
        if (offset !== undefined) {
          for (let index = queue.length - 1; index >= 0; index -= 1) {
            const item = queue[index];
            const id = item?.["update_id"];
            if (!injected.has(item) && typeof id === "number" && id < offset) {
              queue.splice(index, 1);
            }
          }
        }
        const limit = typeof body["limit"] === "number" ? body["limit"] : 100;
        if (queue.length > 0) {
          const batch = queue.slice(0, limit);
          // An injected element is delivered once and then forgotten.
          for (const item of batch) {
            if (injected.delete(item)) queue.splice(queue.indexOf(item), 1);
          }
          return json({ ok: true, result: batch });
        }
        await new Promise<void>((resolve, reject) => {
          waiters.push(resolve);
          signal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("aborted", "AbortError"));
            },
            { once: true },
          );
          if (signal?.aborted === true) reject(new DOMException("aborted", "AbortError"));
        });
      }
    } finally {
      open -= 1;
    }
  }

  const fake: FakeBotApi = {
    urls,
    methods,
    sent,
    answeredCallbacks,
    offsets,
    push: (update) => {
      queue.push(update);
      wake();
    },
    inject: (update) => {
      injected.add(update);
      queue.push(update);
      wake();
    },
    failNext: (method, status, body = { ok: false, description: "fake failure" }) => {
      failures.set(method, [...(failures.get(method) ?? []), { status, body }]);
    },
    networkErrorNext: (method) => {
      networkErrors.set(method, (networkErrors.get(method) ?? 0) + 1);
    },
    openPolls: () => open,
    nextPoll: () =>
      new Promise<void>((resolve) => {
        pollWatchers.push(resolve);
      }),
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      urls.push(url);
      const method = url.split("/").pop() ?? "";
      methods.push(method);
      const pending = networkErrors.get(method) ?? 0;
      if (pending > 0) {
        networkErrors.set(method, pending - 1);
        // Like undici: the message quotes the URL, which holds the token.
        throw new TypeError(`fetch failed: ${url}`);
      }
      const planned = failures.get(method)?.shift();
      if (planned !== undefined) return json(planned.body, planned.status);
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
        string,
        unknown
      >;
      switch (method) {
        case "getMe":
          return json({ ok: true, result: { id: 1, is_bot: true } });
        case "getUpdates":
          return getUpdates(body, init?.signal ?? undefined);
        case "sendMessage": {
          const markup = body["reply_markup"] as
            { inline_keyboard?: { text: string; callback_data: string }[][] } | undefined;
          nextMessageId += 1;
          sent.push({
            chatId: Number(body["chat_id"]),
            text: String(body["text"]),
            messageId: nextMessageId,
            buttons: (markup?.inline_keyboard ?? [])
              .flat()
              .map((button) => ({ text: button.text, data: button.callback_data })),
            edited: false,
          });
          return json({ ok: true, result: { message_id: nextMessageId } });
        }
        case "editMessageText": {
          const target = sent.find((message) => message.messageId === Number(body["message_id"]));
          if (target !== undefined) {
            Object.assign(target, { text: String(body["text"]), buttons: [], edited: true });
          }
          return json({ ok: true, result: true });
        }
        case "answerCallbackQuery":
          answeredCallbacks.push({
            id: String(body["callback_query_id"]),
            text: typeof body["text"] === "string" ? body["text"] : undefined,
          });
          return json({ ok: true, result: true });
        default:
          return json({ ok: false, description: "unknown method" }, 404);
      }
    },
  };
  return fake;
}

/** A private text message update from `userId` (the chat id of a private chat is the user id). */
export function textUpdate(
  updateId: number,
  userId: number,
  text: string,
  extra: Record<string, unknown> = {},
  chat: { id: number; type: string } = { id: userId, type: "private" },
  // The rig clock is fixed at this instant, so a default message is fresh by that clock.
  date = Math.floor(Date.parse("2026-12-11T10:00:00.000Z") / 1000),
): Record<string, unknown> {
  return {
    update_id: updateId,
    message: {
      message_id: updateId + 1000,
      from: { id: userId, is_bot: false, first_name: "Someone" },
      chat,
      date,
      text,
      ...extra,
    },
  };
}

/** A button press update. */
export function callbackUpdate(
  updateId: number,
  userId: number,
  data: string,
  messageId = 101,
  chat: { id: number; type: string } = { id: userId, type: "private" },
): Record<string, unknown> {
  return {
    update_id: updateId,
    callback_query: {
      id: `cb${String(updateId)}`,
      from: { id: userId, is_bot: false, first_name: "Someone" },
      message: { message_id: messageId, chat },
      data,
    },
  };
}
