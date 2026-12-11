import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRedactor } from "@anton/agent-runtime";
import {
  createSqliteAuditLog,
  createSqliteChatRepositories,
  createSqliteMemoryRepository,
  migrateDatabase,
  openDatabase,
} from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import type { AntonEvent, AuditLog, AuditRetention, Clock, Permission } from "@anton/domain";
import { createMemoryRecordService } from "@anton/memory";
import { FakeProvider } from "@anton/model-providers";
import { parsePolicyConfig } from "@anton/policy";
import type { PolicyConfig } from "@anton/policy";
import { createHash } from "node:crypto";
import { isTerminalEvent } from "@anton/shared";
import { afterEach, expect, vi } from "vitest";
import {
  TEST_CONTEXT_BUDGET_TOKENS,
  TEST_SYSTEM_PROMPT,
} from "../application/chat-defaults.test-support.js";
import { createChatServices } from "../application/create-chat-services.js";
import type { ChatServices } from "../application/create-chat-services.js";
import { createIdGenerator } from "../ids/create-id-generator.js";
import { createLogger } from "../logging/create-logger.js";
import { createSecretGuard } from "../memory/secret-guard.js";
import { createTestPolicy } from "../policy/test-policy.test-support.js";
import type { PolicyGate } from "@anton/agent-runtime";
import { createNativeToolRegistry } from "../tools/native-tools.js";
import { registerMemoryTools } from "../tools/memory-tools.js";
import { registerScheduleTools } from "../tools/schedule-tools.js";
import { createScheduleService, createSqliteScheduleStore } from "@anton/jobs";
import { registerObsidianTools } from "../tools/obsidian-tools.js";
import type { VaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import type { HomeAssistantIntegration } from "@anton/integration-home-assistant";
import { createApprovalStack } from "./approval-wiring.js";
import type { ApprovalStack } from "./approval-wiring.js";
import { createApprovalUseCases } from "./decide-approval.js";
import type { ApprovalUseCases } from "./decide-approval.js";

// Test-only composition: the REAL engine, approval service, gate, executor and loop over a temp
// SQLite file, with a scripted fake model. A "restart" is building `start()` again on the same
// file. Never touches the real vault or database.

export interface TestClock extends Clock {
  advance(ms: number): void;
}

export interface Session {
  readonly services: ChatServices;
  readonly stack: ApprovalStack;
  readonly registry: ReturnType<typeof createNativeToolRegistry>;
  readonly useCases: ApprovalUseCases;
  readonly provider: FakeProvider;
  readonly events: AntonEvent[];
  readonly logs: string[];
  readonly db: SqliteDatabase;
  readonly audit: AuditLog & AuditRetention;
  readonly memory: ReturnType<typeof createMemoryRecordService>;
  close(): void;
  waitForTerminal(runId: string): Promise<void>;
  newConversation(): string;
  ask(text: string): { runId: string; conversationId: string };
}

export interface RigOptions {
  readonly policy?: PolicyConfig;
  readonly vault?: VaultFixture;
  readonly rememberEnabled?: boolean;
  readonly ttlMs?: number;
  /** Exact secret values the redactor must mask (stands in for the gateway key). */
  readonly redactionLiterals?: readonly string[];
  readonly writableFolders?: readonly string[];
  /** Home Assistant over a mocked server (P7-08): its tools are registered, `homeassistant.read` granted. */
  readonly homeAssistant?: () => HomeAssistantIntegration;
  /** Told when a run pauses for an approval (P7-05). */
  readonly onApprovalRequired?: (info: { approvalId: string; toolId: string }) => void;
  /** Runs inside `policy.evaluate`, before the real decision: lets a test cancel at that moment. */
  readonly beforePolicy?: (runId: string, session: () => Session) => void;
}

export function createRig(options: RigOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "anton-p503-"));
  const path = join(dir, "anton.db");
  let nowMs = Date.parse("2026-12-09T10:00:00.000Z");
  const clock: TestClock = {
    now: () => new Date(nowMs),
    advance: (ms) => {
      nowMs += ms;
    },
  };
  const sessions: Session[] = [];

  function start(): Session {
    const db = openDatabase({ path });
    migrateDatabase(db);
    const ids = createIdGenerator();
    const audit = createSqliteAuditLog(db, { clock, ids });
    const registry = createNativeToolRegistry("production");
    const logs: string[] = [];
    const logger = createLogger({ level: "silent", secretValues: [] });
    const capture = Object.assign(Object.create(logger) as typeof logger, {
      info: (fields: unknown, message?: string) => logs.push(JSON.stringify([fields, message])),
      warn: (fields: unknown, message?: string) => logs.push(JSON.stringify([fields, message])),
      error: (fields: unknown, message?: string) => logs.push(JSON.stringify([fields, message])),
      debug: (fields: unknown, message?: string) => logs.push(JSON.stringify([fields, message])),
    });
    const redactor = createRedactor({ literals: options.redactionLiterals ?? [] });
    const granted = new Set<Permission>();
    if (options.vault !== undefined) {
      registerObsidianTools(registry, options.vault.memory);
      granted.add("memory.read");
    }
    if (options.homeAssistant !== undefined) {
      options.homeAssistant().integration.tools.register(registry);
      // Read is a run grant, exactly as `wireHomeAssistantIntegration` does. Control is never one.
      granted.add("homeassistant.read");
    }
    // Needs the chat repositories only for the source-message finder: built from a second handle
    // over the same database, exactly like the composition root.
    const memoryRepository = createSqliteMemoryRepository(db, {
      clock,
      ids,
      hashContent: (text) => createHash("sha256").update(text).digest("hex"),
    });
    const memory = createMemoryRecordService({
      repository: memoryRepository,
      looksLikeSecret: createSecretGuard(createRedactor({ literals: [] })),
    });
    // The stack needs the repositories, so they are built first on the same connection.
    const repositories = createSqliteChatRepositories(db, { clock, ids, audit });
    registerMemoryTools(registry, {
      memory,
      repositories,
      rememberEnabled: options.rememberEnabled ?? true,
    });
    const scheduleStore = createSqliteScheduleStore(db, { clock, ids });
    registerScheduleTools(registry, createScheduleService({ store: scheduleStore, clock }));
    const stack = createApprovalStack({
      approvals: repositories.approvals,
      registry,
      clock,
      ids,
      redact: redactor,
      ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
    });
    const provider = new FakeProvider();
    const services = createChatServices({
      database: db,
      provider,
      logger: capture,
      systemPrompt: TEST_SYSTEM_PROMPT,
      contextBudgetTokens: TEST_CONTEXT_BUDGET_TOKENS,
      redactor,
      clock,
      ids,
      audit,
      grantedPermissions: granted,
      policy: wrapPolicy(
        createTestPolicy({
          ...(options.policy === undefined ? {} : { config: options.policy }),
          writableFolders: options.writableFolders ?? ["Anton/Inbox"],
        }),
        (runId) => options.beforePolicy?.(runId, () => session),
      ),
      toolCatalog: registry,
      approvals: stack.wiring,
      ...(options.onApprovalRequired === undefined
        ? {}
        : { onApprovalRequired: options.onApprovalRequired }),
    });
    if (services.chat === undefined) throw new Error("no chat service");
    const chat = services.chat;
    const events: AntonEvent[] = [];
    const record = (event: AntonEvent): void => {
      events.push(event);
    };
    const useCases = createApprovalUseCases({
      service: stack.service,
      approvals: services.repositories.approvals,
      runs: services.repositories.runs,
      bus: services.bus,
      chat,
      logger: capture,
    });
    // eslint-disable-next-line prefer-const -- the policy hook reads it before it is assigned
    let session: Session;
    session = {
      services,
      stack,
      registry,
      useCases,
      provider,
      events,
      logs,
      db,
      audit,
      memory,
      close: () => {
        void services.shutdown();
        if (db.isOpen) db.close();
      },
      waitForTerminal: async (runId) => {
        await vi.waitFor(() => {
          expect(events.some((event) => event.runId === runId && isTerminalEvent(event))).toBe(
            true,
          );
        });
      },
      newConversation: () => services.repositories.conversations.create({}).id,
      ask: (text) => {
        const conversationId = services.repositories.conversations.create({}).id;
        const { runId } = chat.sendMessage({ conversationId, text });
        subscribe(runId);
        return { runId, conversationId };
      },
    };
    function subscribe(runId: string): void {
      const result = services.bus.subscribe(runId, { onEvent: record, onClose: () => undefined });
      if (result.status === "subscribed") for (const event of result.replay) record(event);
    }
    // Catch every run's events, including a resumed one after a restart.
    const original = services.bus.publish.bind(services.bus);
    (services.bus as { publish: typeof original }).publish = (input) => {
      const event = original(input);
      record(event);
      return event;
    };
    sessions.push(session);
    return session;
  }

  function cleanup(): void {
    for (const session of sessions.splice(0)) session.close();
    rmSync(dir, { recursive: true, force: true });
  }
  afterEach(cleanup);
  return { start, clock, dir, path, policy: parsePolicyConfig };
}

function wrapPolicy(inner: PolicyGate, before: (runId: string) => void): PolicyGate {
  return {
    evaluate: (query) => {
      before(query.runId);
      return inner.evaluate(query);
    },
  };
}
