import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  createSqliteAuditLog,
  createSqliteAuthStore,
  createSqliteMemoryRepository,
  migrateDatabase,
  openDatabase,
} from "@anton/database";
import { createMemoryRecordService } from "@anton/memory";
import type { MemoryRecordService } from "@anton/memory";
import type { SqliteDatabase } from "@anton/database";
import type { AntonEvent, AuthStore, ChatRepositories, Clock, EventBus } from "@anton/domain";
import { FakeProvider } from "@anton/model-providers";
import type { FakeScript } from "@anton/model-providers";
import { apiErrorBodySchema } from "@anton/shared";
import type { ApiErrorCode } from "@anton/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, expect } from "vitest";
import {
  TEST_CONTEXT_BUDGET_TOKENS,
  TEST_SYSTEM_PROMPT,
  testRedactor,
} from "../application/chat-defaults.test-support.js";
import { createAccessPolicy } from "../app/access-policy.js";
import type { AccessPolicy } from "../app/access-policy.js";
import { buildApp } from "../app/build-app.js";
import type { IntegrationApiDeps } from "./integration-routes.js";
import type { TaskApiDeps } from "./task-routes.js";
import type { SystemApiDeps } from "./system-routes.js";
import type { ServerTimeouts } from "../app/build-app.js";
import { createSessionStreams } from "../auth/session-streams.js";
import { createIdGenerator } from "../ids/create-id-generator.js";
import { wireNotifications } from "../wire-notifications.js";
import { wirePush } from "../wire-push.js";
import { generateVapidKeyPair } from "@anton/jobs";
import type { PushStack } from "../wire-push.js";
import type { NotificationsStack } from "../wire-notifications.js";
import { createChatServices } from "../application/create-chat-services.js";
import type { ChatServices } from "../application/create-chat-services.js";
import { createLogger, createPinoLogger } from "../logging/create-logger.js";
import type { LoggerOptions } from "../logging/create-logger.js";
import { createSseConnectionRegistry } from "../sse/sse-connection-registry.js";
import type { SseConnectionRegistry } from "../sse/sse-connection-registry.js";
import { MAX_SSE_CONNECTIONS } from "../sse/sse-constants.js";
import { ManualScheduler, waitUntil } from "../sse/sse.test-support.js";
import { parseWireEvents } from "../sse/sse-test-client.test-support.js";
import type { ClientHead, SseClient } from "../sse/sse-test-client.test-support.js";

// Test-only wiring for the HTTP API tests: a real listening app over a temp-file database, so
// a restart can rebuild everything on the same file. The build excludes it (tsconfig.build.json).

const LOOPBACK_HOST = "127.0.0.1";
const DATABASE_FILE_NAME = "anton-test.db";
const JSON_CONTENT_TYPE = "application/json";
const LOG_OPTIONS: LoggerOptions = { level: "debug", secretValues: [] };

export interface ApiHarnessOptions {
  /** False builds the app without a provider, so `chat` is undefined. Defaults to true. */
  readonly withModel?: boolean;
  readonly maxSseConnections?: number;
  /** Serves a built web UI directory (P10-01). */
  readonly webRoot?: string;
  /** Shortened server timeouts, to prove their behaviour without waiting. */
  readonly timeouts?: ServerTimeouts;
  /** Replaces the system clock, so a test can order timestamps without waiting for real time. */
  readonly clock?: Clock;
  /** Runs the app with `AUTH_MODE=required` (P5-06). Absent: every request is the localhost user. */
  readonly auth?: { readonly clock?: Clock; readonly sessionLifetimeMs?: number };
  /**
   * Behaves like a server reached through an HTTPS front (P10-04): the origins (and their hosts)
   * are accepted next to loopback, and cookies are Secure. Needs `auth`. The socket stays on
   * loopback, a test sets the Host and Origin headers.
   */
  readonly remote?: { readonly origins: readonly string[] };
  /** Told of every route as it is registered. */
  readonly onRoute?: (route: { readonly method: string; readonly url: string }) => void;
  /** Adds the Web Push device routes (P9-03) with a generated VAPID pair. */
  readonly push?: boolean;
  /** Adds the integration routes (P6-04) over the harness database. */
  readonly integrations?: (database: SqliteDatabase) => IntegrationApiDeps;
  /** Adds the jobs dashboard routes (P7-09) over the harness database. */
  readonly tasks?: (database: SqliteDatabase) => TaskApiDeps;
  /** Adds the readiness and system status routes (P10-03) over the harness database. */
  readonly system?: (database: SqliteDatabase) => SystemApiDeps;
  /** Registers test-only routes before the app listens. */
  readonly registerExtraRoutes?: (app: FastifyInstance) => void;
}

/**
 * A clock whose every reading is one millisecond later than the previous one, so records made
 * one after another never share a timestamp and ordering by time needs no luck.
 */
export function createSteppingClock(startIso = "2026-01-02T03:04:05.000Z"): Clock {
  let currentMs = Date.parse(startIso);
  return {
    now: () => {
      currentMs += 1;
      return new Date(currentMs);
    },
  };
}

export interface RequestOptions {
  readonly headers?: Readonly<Record<string, string>>;
  /** Serialized as JSON, with a JSON content type. */
  readonly json?: unknown;
  /** Sent as is, with `contentType` when given. */
  readonly rawBody?: string;
  readonly contentType?: string;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly text: string;
  /** Parsed JSON, or undefined when the body is empty or not JSON. */
  readonly body: unknown;
}

function parseJsonOrUndefined(text: string): unknown {
  if (text === "") {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function buildRequestPayload(options: RequestOptions): {
  readonly payload: string | undefined;
  readonly contentType: string | undefined;
} {
  if (options.json !== undefined) {
    return { payload: JSON.stringify(options.json), contentType: JSON_CONTENT_TYPE };
  }
  return { payload: options.rawBody, contentType: options.contentType };
}

/** Records the head and body of a response. `ended` resolves on end, close or error. */
function recordResponse(request: http.ClientRequest, abort: () => void): SseClient {
  let received = "";
  let clean = false;
  let resolveHead: (head: ClientHead) => void = () => undefined;
  let rejectHead: (reason: Error) => void = () => undefined;
  let hasHead = false;
  const head = new Promise<ClientHead>((resolve, reject) => {
    resolveHead = resolve;
    rejectHead = reject;
  });
  // A test that aborts early may never await the head.
  head.catch(() => undefined);
  let resolveEnded: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => {
    resolveEnded = resolve;
  });
  const finish = (): void => {
    if (!hasHead) {
      rejectHead(new Error("The connection ended before a response."));
    }
    resolveEnded();
  };

  request.on("response", (incoming) => {
    hasHead = true;
    resolveHead({ status: incoming.statusCode ?? 0, headers: incoming.headers });
    incoming.setEncoding("utf8");
    incoming.on("data", (chunk: string) => {
      received += chunk;
    });
    incoming.on("end", () => {
      clean = true;
      finish();
    });
    incoming.on("close", finish);
  });
  request.on("error", finish);
  request.on("close", finish);
  return { head, ended, text: () => received, endedCleanly: () => clean, abort };
}

function parseRawResponse(wire: string): HttpResponse {
  const separator = wire.indexOf("\r\n\r\n");
  const head = separator === -1 ? wire : wire.slice(0, separator);
  const text = separator === -1 ? "" : wire.slice(separator + 4);
  const [statusLine = "", ...headerLines] = head.split("\r\n");
  const headers: IncomingHttpHeaders = {};
  for (const line of headerLines) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
    }
  }
  return {
    status: Number(statusLine.split(" ")[1] ?? 0),
    headers,
    text: wire,
    body: parseJsonOrUndefined(text),
  };
}

export class ApiHarness {
  readonly provider = new FakeProvider();
  /** Every log line of the app and the chat services, as JSON text. */
  readonly logs: string[] = [];
  readonly scheduler = new ManualScheduler();

  private readonly directory = mkdtempSync(join(tmpdir(), "anton-api-"));
  private readonly databasePath = join(this.directory, DATABASE_FILE_NAME);
  private readonly clients = new Set<SseClient>();
  private current: RunningServer | undefined;
  private subscribes = 0;
  private disposed = false;

  private constructor(private readonly options: ApiHarnessOptions) {}

  static async start(options: ApiHarnessOptions = {}): Promise<ApiHarness> {
    const harness = new ApiHarness(options);
    try {
      await harness.boot();
    } catch (error) {
      await harness.dispose();
      throw error;
    }
    return harness;
  }

  get app(): FastifyInstance {
    return this.running().app;
  }

  get port(): number {
    return this.running().port;
  }

  get chat(): ChatServices["chat"] {
    return this.running().services.chat;
  }

  get repositories(): ChatRepositories {
    return this.running().services.repositories;
  }

  get memoryRecords(): MemoryRecordService {
    return this.running().memoryRecords;
  }

  /** Only with the `auth` option. */
  get authStore(): AuthStore {
    const store = this.running().authStore;
    if (store === undefined) throw new Error("The harness runs without auth.");
    return store;
  }

  /** Only with the `push` option. */
  get push(): PushStack {
    const push = this.running().push;
    if (push === undefined) throw new Error("The harness runs without push.");
    return push;
  }

  /** The notification service and its in-app channel, over the harness database. */
  get notifications(): NotificationsStack {
    return this.running().notifications;
  }

  get database(): SqliteDatabase {
    return this.running().database;
  }

  get databaseFile(): string {
    return this.databasePath;
  }

  get origin(): string {
    return `http://127.0.0.1:${String(this.port)}`;
  }

  get registry(): SseConnectionRegistry {
    return this.running().registry;
  }

  /** How often an SSE route asked the bus for a subscription. */
  get subscribeCalls(): number {
    return this.subscribes;
  }

  request(method: string, path: string, options: RequestOptions = {}): Promise<HttpResponse> {
    const { payload, contentType } = buildRequestPayload(options);
    const headers: Record<string, string> = { ...options.headers };
    if (contentType !== undefined) {
      headers["content-type"] = contentType;
    }
    if (payload !== undefined) {
      headers["content-length"] = String(Buffer.byteLength(payload));
    }
    return new Promise((resolve, reject) => {
      const request = http.request(
        { host: LOOPBACK_HOST, port: this.port, method, path, headers, agent: false },
        (incoming) => {
          incoming.setEncoding("utf8");
          let text = "";
          incoming.on("data", (chunk: string) => {
            text += chunk;
          });
          incoming.on("end", () => {
            resolve({
              status: incoming.statusCode ?? 0,
              headers: incoming.headers,
              text,
              body: parseJsonOrUndefined(text),
            });
          });
        },
      );
      request.on("error", reject);
      request.end(payload);
    });
  }

  /** Sends raw bytes over a plain socket, for requests `http.request` refuses to build. */
  rawExchange(wire: string): Promise<HttpResponse> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: LOOPBACK_HOST, port: this.port });
      let received = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        received += chunk;
      });
      socket.on("error", reject);
      socket.on("close", () => {
        resolve(parseRawResponse(received));
      });
      socket.write(wire);
    });
  }

  json(method: string, path: string, body?: unknown): Promise<HttpResponse> {
    return this.request(method, path, body === undefined ? {} : { json: body });
  }

  /** An SSE client for one run. It is aborted by `dispose` if the test forgets to. */
  openEventStream(runId: string, headers: Record<string, string> = {}): SseClient {
    const request = http.get(
      {
        host: LOOPBACK_HOST,
        port: this.port,
        path: `/api/v1/runs/${runId}/events`,
        headers,
        agent: false,
      },
      () => undefined,
    );
    const client = recordResponse(request, () => request.destroy());
    this.clients.add(client);
    return client;
  }

  /** An SSE client for the notification stream. It is aborted by `dispose` if the test forgets to. */
  openNotificationStream(headers: Record<string, string> = {}): SseClient {
    const request = http.get(
      {
        host: LOOPBACK_HOST,
        port: this.port,
        path: "/api/v1/notifications/stream",
        headers,
        agent: false,
      },
      () => undefined,
    );
    const client = recordResponse(request, () => request.destroy());
    this.clients.add(client);
    return client;
  }

  async createConversation(title?: string): Promise<string> {
    const response = await this.json(
      "POST",
      "/api/v1/conversations",
      title === undefined ? undefined : { title },
    );
    return (response.body as { id: string }).id;
  }

  /** Resolves once the conversation has no active run, so a new send or cancel sees it settled. */
  async waitForIdle(conversationId: string): Promise<void> {
    await waitUntil(() => this.chat?.activeRunId(conversationId) === null);
  }

  /** Scripts one answer, sends `text`, reads the stream to its end and waits for the run to settle. */
  async runChat(
    conversationId: string,
    text: string,
    script: FakeScript,
  ): Promise<{ readonly runId: string; readonly events: AntonEvent[] }> {
    this.provider.enqueue(script);
    const sent = await this.json("POST", `/api/v1/conversations/${conversationId}/messages`, {
      text,
    });
    expect(sent.status).toBe(202);
    const { runId } = sent.body as { runId: string };
    const client = this.openEventStream(runId);
    await client.ended;
    await this.waitForIdle(conversationId);
    return { runId, events: parseWireEvents(client.text()) };
  }

  /** Stops the app and the services, then rebuilds both over the same database file. */
  async restart(prepare?: (database: SqliteDatabase) => void): Promise<void> {
    await this.stop();
    await this.boot(prepare);
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const client of this.clients) {
      client.abort();
    }
    this.clients.clear();
    try {
      await this.stop();
    } finally {
      rmSync(this.directory, { recursive: true, force: true });
    }
  }

  private running(): RunningServer {
    if (this.current === undefined) {
      throw new Error("The harness is not running.");
    }
    return this.current;
  }

  private async boot(prepare?: (database: SqliteDatabase) => void): Promise<void> {
    const sink = {
      write: (line: string): void => {
        this.logs.push(line);
      },
    };
    const database = openDatabase({ path: this.databasePath });
    let services: ChatServices | undefined;
    try {
      migrateDatabase(database);
      prepare?.(database);
      services = createChatServices({
        systemPrompt: TEST_SYSTEM_PROMPT,
        contextBudgetTokens: TEST_CONTEXT_BUDGET_TOKENS,
        redactor: testRedactor,
        database,
        provider: this.options.withModel === false ? undefined : this.provider,
        ...(this.options.clock === undefined ? {} : { clock: this.options.clock }),
        logger: createLogger(LOG_OPTIONS, sink),
      });
      const memoryRecords = createMemoryRecordService({
        repository: createSqliteMemoryRepository(database, {
          clock: this.options.clock ?? { now: () => new Date() },
          ids: createIdGenerator(),
          hashContent: (text) => createHash("sha256").update(text).digest("hex"),
        }),
        looksLikeSecret: (text) => testRedactor(text) !== text,
      });
      const authStore =
        this.options.auth === undefined
          ? undefined
          : createSqliteAuthStore(database, {
              clock: this.options.auth.clock ?? { now: () => new Date() },
              ids: createIdGenerator(),
              audit: createSqliteAuditLog(database, {
                clock: this.options.auth.clock ?? { now: () => new Date() },
                ids: createIdGenerator(),
              }),
            });
      const push =
        this.options.push === true
          ? wirePush({
              database,
              clock: this.options.clock ?? { now: () => new Date() },
              ids: createIdGenerator(),
              logger: createLogger(LOG_OPTIONS, sink),
              config: {
                vapid: { ...generateVapidKeyPair(), subject: "mailto:test@example.invalid" },
                endpointAllowlist: ["fcm.googleapis.com", "*.notify.windows.com"],
              },
            })
          : undefined;
      const notifications = wireNotifications({
        database,
        clock: this.options.clock ?? { now: () => new Date() },
        ids: createIdGenerator(),
        logger: createLogger(LOG_OPTIONS, sink),
        config: { quietHours: undefined, timeZone: "UTC", rateLimitMax: 10, retentionDays: 0 },
        ...(push?.channel === undefined ? {} : { extraChannels: [push.channel] }),
      });
      const registry = createSseConnectionRegistry({
        maxConnections: this.options.maxSseConnections ?? MAX_SSE_CONNECTIONS,
      });
      // The policy needs the real port, which only exists after listening. The sets are filled
      // then, and no request can arrive before `listen` resolves.
      const allowedHosts = new Set<string>();
      const allowedOrigins = new Set<string>();
      const access: AccessPolicy = { allowedHosts, allowedOrigins };
      const app = buildApp({
        loggerInstance: createPinoLogger(LOG_OPTIONS, sink),
        version: "0.0.0-test",
        now: () => Date.now(),
        access,
        ...(this.options.timeouts === undefined ? {} : { timeouts: this.options.timeouts }),
        memoryRecords,
        ...(push === undefined ? {} : { pushApi: push.api }),
        notificationApi: {
          service: notifications.service,
          inApp: notifications.inApp,
          sse: { registry, scheduleInterval: this.scheduler.schedule },
        },
        ...(this.options.webRoot === undefined ? {} : { webRoot: this.options.webRoot }),
        ...(this.options.onRoute === undefined ? {} : { onRoute: this.options.onRoute }),
        ...(this.options.integrations === undefined
          ? {}
          : { integrationApi: this.options.integrations(database) }),
        ...(this.options.tasks === undefined ? {} : { taskApi: this.options.tasks(database) }),
        ...(this.options.system === undefined ? {} : { systemApi: this.options.system(database) }),
        ...(authStore === undefined
          ? {}
          : {
              auth: {
                mode: "required" as const,
                secureCookies: this.options.remote !== undefined,
                store: authStore,
                clock: this.options.auth?.clock ?? { now: () => new Date() },
                access,
                streams: createSessionStreams(),
                ...(this.options.auth?.sessionLifetimeMs === undefined
                  ? {}
                  : { sessionLifetimeMs: this.options.auth.sessionLifetimeMs }),
              },
            }),
        chatApi: {
          chat: services.chat,
          repositories: services.repositories,
          bus: this.countingBus(services.bus),
          redactor: testRedactor,
          sse: { registry, scheduleInterval: this.scheduler.schedule },
        },
      });
      this.options.registerExtraRoutes?.(app);
      await app.listen({ host: LOOPBACK_HOST, port: 0 });
      const { port } = app.server.address() as AddressInfo;
      allowPort({ allowedHosts, allowedOrigins }, port, this.options.remote?.origins ?? []);
      this.current = {
        app,
        services,
        database,
        registry,
        port,
        memoryRecords,
        authStore,
        notifications,
        push,
      };
    } catch (error) {
      await services?.shutdown();
      if (database.isOpen) {
        database.close();
      }
      throw error;
    }
  }

  private async stop(): Promise<void> {
    const running = this.current;
    this.current = undefined;
    if (running === undefined) {
      return;
    }
    try {
      await running.app.close();
    } finally {
      running.notifications.stop();
      try {
        await running.services.shutdown();
      } finally {
        if (running.database.isOpen) {
          running.database.close();
        }
      }
    }
  }

  private countingBus(bus: EventBus): EventBus {
    return {
      publish: (input) => bus.publish(input),
      subscribe: (runId, listener, options) => {
        this.subscribes += 1;
        return bus.subscribe(runId, listener, options);
      },
    };
  }
}

interface RunningServer {
  readonly app: FastifyInstance;
  readonly services: ChatServices;
  readonly database: SqliteDatabase;
  readonly registry: SseConnectionRegistry;
  readonly port: number;
  readonly memoryRecords: MemoryRecordService;
  readonly authStore: AuthStore | undefined;
  readonly notifications: NotificationsStack;
  readonly push: PushStack | undefined;
}

function allowPort(
  target: { readonly allowedHosts: Set<string>; readonly allowedOrigins: Set<string> },
  port: number,
  remoteOrigins: readonly string[],
): void {
  const policy = createAccessPolicy({
    port,
    extraOrigins: remoteOrigins,
    trustOriginHosts: remoteOrigins.length > 0,
  });
  for (const host of policy.allowedHosts) {
    target.allowedHosts.add(host);
  }
  for (const origin of policy.allowedOrigins) {
    target.allowedOrigins.add(origin);
  }
}

/** Asserts the standard error shape: status, a known code, and the strict body schema. */
export function expectApiError(response: HttpResponse, status: number, code: ApiErrorCode): void {
  expect(response.status).toBe(status);
  const parsed = apiErrorBodySchema.parse(response.body);
  expect(parsed.error.code).toBe(code);
}

/** Starts harnesses on demand and disposes every one of them after each test. */
export function useApiHarness(
  defaults: ApiHarnessOptions = {},
): (options?: ApiHarnessOptions) => Promise<ApiHarness> {
  const started: ApiHarness[] = [];
  afterEach(async () => {
    const toDispose = started.splice(0);
    for (const harness of toDispose) {
      await harness.dispose();
    }
  });
  return async (options = {}) => {
    const harness = await ApiHarness.start({ ...defaults, ...options });
    started.push(harness);
    return harness;
  };
}
