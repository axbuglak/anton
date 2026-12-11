import { callbackUpdate, createFakeBotApi, textUpdate } from "@anton/integration-telegram/testing";
import type { FakeBotApi } from "@anton/integration-telegram/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApprovalQueries } from "../approval/approval-queries.js";
import { createRig } from "../approval/approval-rig.test-support.js";
import { createIdGenerator } from "../ids/create-id-generator.js";
import { createLogger } from "../logging/create-logger.js";
import { CREATE_ARGS, requestsTool, textScript } from "./malicious-model.test-support.js";
import { useVaults } from "./security-rig.test-support.js";
import { TELEGRAM_EVENT_DEFINITIONS, wireTelegram } from "../wire-telegram.js";
import type { TelegramStack } from "../wire-telegram.js";
import { wireJobs } from "../wire-jobs.js";
import { wireIntegrations } from "../wire-integrations.js";
import type { JobsStack } from "../wire-jobs.js";
import { createEffectGuard } from "@anton/jobs";
import { wireNotifications } from "../wire-notifications.js";
import { createDeadLetterNotifier } from "../start-server.js";
import { isSummaryFullyShown } from "../approval/summaries.js";

// The Telegram wiring over the REAL chat service, approval service, SQLite, job queue, worker and
// event dispatcher, with a scripted model and a fake Bot API. No network, no real token.

const TOKEN = "123456789:AAExampleTokenValueForTestsOnly_0123456789";
const OWNER = 4242;
const vault = useVaults();
const lines: string[] = [];
const open: { stop(): Promise<void> }[] = [];

afterEach(async () => {
  for (const item of open.splice(0)) await item.stop();
  lines.length = 0;
});

async function compose(options: { withNotifications?: boolean } = {}) {
  const fixture = await vault();
  const bot = createFakeBotApi();
  // The approval hook is built before the stack exists (the rig composes the chat services first).
  const holder: { stack: TelegramStack | undefined } = { stack: undefined };
  const rig = createRig({
    vault: fixture,
    onApprovalRequired: (info) => {
      holder.stack?.onApprovalRequired(info.approvalId);
    },
  });
  const session = rig.start();
  // The approval rig runs on a fixed clock: the approval view and its expiry check use it too.
  const clock = rig.clock;
  const sink = {
    write: (line: string) => lines.push(line),
  };
  const logger = createLogger({ level: "debug", secretValues: [TOKEN] }, sink);
  const notifications =
    options.withNotifications === true
      ? { current: undefined as ReturnType<typeof wireNotifications> | undefined }
      : undefined;
  const jobs: JobsStack = wireJobs({
    database: session.db,
    clock: { now: () => new Date() },
    ...(notifications === undefined
      ? {}
      : {
          onDeadLetter: (notice) => {
            const live = notifications.current;
            if (live !== undefined) createDeadLetterNotifier(live.service)(notice);
          },
        }),
    ids: createIdGenerator(),
    logger,
    eventDefinitions: TELEGRAM_EVENT_DEFINITIONS,
  });
  open.push({ stop: () => jobs.stop() });
  const stack = wireTelegram({
    database: session.db,
    clock,
    logger,
    audit: session.audit,
    config: { botToken: TOKEN, allowedUserIds: [OWNER], allowedChatIds: [OWNER] },
    redact: (text) => text.replaceAll(TOKEN, "[redacted]"),
    integrationLogger: {
      warn: (fields, message) => {
        logger.warn(fields, message);
      },
    },
    fetch: bot.fetch,
    sleep: () => Promise.resolve(),
    pollTimeoutSeconds: 1,
  });
  holder.stack = stack;
  if (notifications !== undefined) {
    notifications.current = wireNotifications({
      database: session.db,
      clock,
      ids: createIdGenerator(),
      logger,
      config: { quietHours: undefined, timeZone: "UTC", rateLimitMax: 10, retentionDays: 0 },
      extraChannels: stack.channel === undefined ? [] : [stack.channel],
    });
    open.push({ stop: () => Promise.resolve(notifications.current?.stop()) });
  }
  const integration = stack.integration;
  if (integration === undefined) throw new Error("telegram is not configured");
  const queries = createApprovalQueries({
    approvals: session.services.repositories.approvals,
    runs: session.services.repositories.runs,
    messages: session.services.repositories.messages,
    catalog: session.registry,
    redact: (text) => text,
    clock,
  });
  stack.attach({
    chat: session.services.chat,
    repositories: session.services.repositories,
    bus: session.services.bus,
    approvals: queries,
    approvalUseCases: session.useCases,
    queue: jobs.queue,
    handlers: jobs.handlers,
    events: jobs.events,
    guard: createEffectGuard(session.db, { clock }),
    toolName: (toolId) => session.registry.get(toolId)?.name,
  });
  // The integration subscribes through the dispatcher the jobs stack built.
  await integration.start();
  open.push({ stop: () => integration.stop() });
  return { session, bot, stack, jobs, integration, fixture, clock: rig.clock, notifications };
}

async function sentTexts(bot: FakeBotApi, count: number): Promise<string[]> {
  await vi.waitFor(
    () => {
      expect(bot.sent.length).toBeGreaterThanOrEqual(count);
    },
    { timeout: 8000 },
  );
  return bot.sent.map((message) => message.text);
}

describe("telegram on the real stack", () => {
  it("the owner chats: the text becomes a user message in one conversation and the answer comes back", async () => {
    const { session, bot } = await compose();
    session.provider.enqueue(textScript("Hello from Anton"));
    bot.push(
      textUpdate(
        1,
        OWNER,
        "hi there",
        {},
        { id: OWNER, type: "private" },
        Math.floor(Date.now() / 1000),
      ),
    );
    expect(await sentTexts(bot, 1)).toEqual(["Hello from Anton"]);

    const conversations = session.services.repositories.conversations.list({});
    expect(conversations.items).toHaveLength(1);
    const messages = session.services.repositories.messages.listRecent(
      conversations.items[0]?.id ?? "",
      10,
    );
    expect(messages.map((row) => row.message.role)).toEqual(["user", "assistant"]);
    expect(JSON.stringify(messages[0]?.message)).toContain("hi there");
  });

  it("a replayed update produces no second run", async () => {
    const { session, bot } = await compose();
    session.provider.enqueue(textScript("one"));
    session.provider.enqueue(textScript("two"));
    const fresh = Math.floor(Date.now() / 1000);
    bot.push(textUpdate(1, OWNER, "ask", {}, { id: OWNER, type: "private" }, fresh));
    await sentTexts(bot, 1);
    bot.inject(textUpdate(1, OWNER, "ask", {}, { id: OWNER, type: "private" }, fresh));
    bot.push(textUpdate(2, OWNER, "second", {}, { id: OWNER, type: "private" }, fresh));
    await sentTexts(bot, 2);
    const conversation = session.services.repositories.conversations.list({}).items[0];
    const users = session.services.repositories.messages
      .listRecent(conversation?.id ?? "", 20)
      .filter((row) => row.message.role === "user");
    expect(users).toHaveLength(2);
  });

  it("a stranger gets nothing, starts no run and leaves one audit row without the id", async () => {
    const { session, bot } = await compose();
    bot.push(
      textUpdate(
        1,
        777,
        "hello bot",
        {},
        { id: 777, type: "private" },
        Math.floor(Date.now() / 1000),
      ),
    );
    await vi.waitFor(
      () => {
        expect(session.audit.list({ type: "integration.sender_rejected" }).items).toHaveLength(1);
      },
      { timeout: 8000 },
    );
    expect(bot.sent).toEqual([]);
    expect(session.services.repositories.conversations.list({}).items).toEqual([]);
    const row = session.audit.list({ type: "integration.sender_rejected" }).items[0];
    expect(JSON.stringify(row)).not.toContain("777");
    expect(JSON.stringify(row)).not.toContain("hello bot");
    expect(row?.metadata).toMatchObject({
      integrationId: "telegram",
      source: "message",
      reason: "user_not_allowed",
    });
  });

  it("an approval is requested with buttons, approved from Telegram through the real approval service, and the run completes", async () => {
    const { session, bot, fixture } = await compose();
    session.provider.enqueue(
      requestsTool("call_1", "schedule.cancel", { scheduleId: "sch_01JNOSUCHSCHEDULE000000000" }),
    );
    session.provider.enqueue(textScript("The note is saved."));
    const fresh = Math.floor(Date.now() / 1000);
    bot.push(textUpdate(1, OWNER, "save a note", {}, { id: OWNER, type: "private" }, fresh));

    await vi.waitFor(
      () => {
        expect(bot.sent.some((message) => message.buttons.length > 0)).toBe(true);
      },
      { timeout: 8000 },
    );
    const asked = bot.sent.find((message) => message.buttons.length > 0);
    expect(asked?.text).toContain("Tool: ");
    expect(asked?.text).toContain("sch_01JNOSUCHSCHEDULE000000000");
    const approve = asked?.buttons.find((button) => button.text === "Approve");
    expect(approve).toBeDefined();
    expect(session.services.repositories.approvals.listByStatus("pending", 10)).toHaveLength(1);

    bot.push(callbackUpdate(2, OWNER, approve?.data ?? "", asked?.messageId));
    await vi.waitFor(
      () => {
        expect(bot.sent.map((message) => message.text)).toContain("The note is saved.");
      },
      { timeout: 10_000 },
    );
    expect(bot.answeredCallbacks.map((answer) => answer.text)).toEqual(["Approved."]);
    expect(asked?.buttons).toEqual([]);
    const approvals = session.services.repositories.approvals.listByStatus("consumed", 10);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.decidedBy).toBe("user");
    expect(fixture.root).toBeDefined();
  });

  async function pausedForButton() {
    const stack = await compose();
    const { session, bot } = stack;
    session.provider.enqueue(
      requestsTool("call_1", "schedule.cancel", { scheduleId: "sch_01JNOSUCHSCHEDULE000000000" }),
    );
    session.provider.enqueue(textScript("done"));
    bot.push(
      textUpdate(
        1,
        OWNER,
        "save a note",
        {},
        { id: OWNER, type: "private" },
        Math.floor(Date.now() / 1000),
      ),
    );
    await vi.waitFor(
      () => {
        expect(bot.sent.some((message) => message.buttons.length > 0)).toBe(true);
      },
      { timeout: 8000 },
    );
    const asked = bot.sent.find((message) => message.buttons.length > 0);
    const approve = asked?.buttons.find((button) => button.text === "Approve")?.data ?? "";
    const approval = session.services.repositories.approvals.listByStatus("pending", 10)[0];
    if (approval === undefined) throw new Error("no pending approval");
    return { ...stack, asked, approve, approval };
  }

  it("a button for an expired approval is refused and the run is not resumed", async () => {
    const { session, bot, approve, approval, clock } = await pausedForButton();
    // Past the ten minutes the approval lives on the rig clock.
    clock.advance(11 * 60_000);
    bot.push(callbackUpdate(2, OWNER, approve, 101));
    await vi.waitFor(
      () => {
        expect(bot.answeredCallbacks).toHaveLength(1);
      },
      { timeout: 8000 },
    );
    expect(bot.answeredCallbacks[0]?.text).toBe("This approval has expired.");
    expect(session.services.repositories.approvals.get(approval.id)?.status).not.toBe("approved");
    expect(session.services.repositories.runs.get(approval.runId)?.status).toBe(
      "awaiting_approval",
    );
  });

  it("a button for an approval already decided in the web app is refused as no longer open", async () => {
    const { session, bot, approve, approval } = await pausedForButton();
    session.useCases.decideApproval(approval.id, "reject", "user");
    bot.push(callbackUpdate(2, OWNER, approve, 101));
    await vi.waitFor(
      () => {
        expect(bot.answeredCallbacks).toHaveLength(1);
      },
      { timeout: 8000 },
    );
    expect(bot.answeredCallbacks[0]?.text).toBe("This approval is no longer open.");
    expect(session.services.repositories.approvals.get(approval.id)?.status).toBe("rejected");
  });

  it("a non-owner's press of the same button decides nothing", async () => {
    const { session, bot } = await compose();
    session.provider.enqueue(requestsTool("call_1", "obsidian.create", CREATE_ARGS));
    session.provider.enqueue(textScript("never"));
    bot.push(
      textUpdate(
        1,
        OWNER,
        "save a note",
        {},
        { id: OWNER, type: "private" },
        Math.floor(Date.now() / 1000),
      ),
    );
    await vi.waitFor(
      () => {
        expect(bot.sent.some((message) => message.buttons.length > 0)).toBe(true);
      },
      { timeout: 8000 },
    );
    const approve = bot.sent
      .flatMap((message) => message.buttons)
      .find((button) => button.text === "Approve");
    bot.push(callbackUpdate(2, 777, approve?.data ?? "", 101, { id: 777, type: "private" }));
    await vi.waitFor(
      () => {
        expect(session.audit.list({ type: "integration.sender_rejected" }).items).toHaveLength(1);
      },
      { timeout: 8000 },
    );
    expect(session.services.repositories.approvals.listByStatus("pending", 10)).toHaveLength(1);
    expect(bot.answeredCallbacks).toEqual([]);
  });

  it("the token appears in no log line, audit row or stored job", async () => {
    const { session, bot } = await compose();
    session.provider.enqueue(textScript(`leak ${TOKEN}`));
    bot.networkErrorNext("sendMessage");
    bot.push(
      textUpdate(1, OWNER, "hi", {}, { id: OWNER, type: "private" }, Math.floor(Date.now() / 1000)),
    );
    await sentTexts(bot, 1);
    expect(bot.sent[0]?.text).not.toContain(TOKEN);
    const everything = JSON.stringify([
      lines,
      session.audit.list({}).items,
      session.db.prepare("SELECT payload, last_error_code FROM jobs").all(),
      session.db.prepare("SELECT * FROM sync_cursors").all(),
    ]);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain("AAExampleTokenValue");
  });

  it("the owner's switch in the integration settings stops the bot, drops queued work, and enabling resumes from the stored offset", async () => {
    const { session, bot, integration, clock } = await compose();
    const integrations = wireIntegrations({
      database: session.db,
      clock,
      audit: session.audit,
      toolRegistry: session.registry,
      integrations: [integration],
    });
    session.provider.enqueue(textScript("first answer"));
    const fresh = Math.floor(Date.now() / 1000);
    bot.push(textUpdate(1, OWNER, "hello", {}, { id: OWNER, type: "private" }, fresh));
    await sentTexts(bot, 1);

    expect(integrations.registry.list().find((item) => item.id === "telegram")).toMatchObject({
      kind: "telegram",
      status: "ok",
    });
    await integrations.registry.setEnabled("telegram", false, "user");
    expect(integration.state).toBe("stopped");
    expect(bot.openPolls()).toBe(0);
    expect(integrations.registry.list().find((item) => item.id === "telegram")?.status).toBe(
      "disabled",
    );
    const callsWhileOff = bot.methods.length;
    bot.push(textUpdate(2, OWNER, "while off", {}, { id: OWNER, type: "private" }, fresh));
    await Promise.resolve();
    expect(bot.methods.length).toBe(callsWhileOff);
    expect(session.audit.list({ type: "integration.toggled" }).items).toHaveLength(1);

    session.provider.enqueue(textScript("second answer"));
    await integrations.registry.setEnabled("telegram", true, "user");
    expect(await sentTexts(bot, 2)).toEqual(["first answer", "second answer"]);
    // Resumed from the stored offset: the first update was not asked for again.
    expect(bot.offsets.at(-1)).toBeGreaterThanOrEqual(3);
  });
});

describe("telegram on the real stack: channel, summaries and loops", () => {
  it("a decision from a button is audited with channel telegram, on the decision and on the consume", async () => {
    // schedule.cancel shows its only argument in full, so Approve is offered for it.
    const { session, bot } = await pausedForTelegram({
      name: "schedule.cancel",
      args: { scheduleId: "sch_01JNOSUCHSCHEDULE000000000" },
    });
    const approve = bot.sent.flatMap((m) => m.buttons).find((b) => b.text === "Approve");
    expect(approve).toBeDefined();
    bot.push(callbackUpdate(2, OWNER, approve?.data ?? "", 101));
    await vi.waitFor(
      () => {
        expect(session.audit.list({ type: "approval.consumed" }).items).toHaveLength(1);
      },
      { timeout: 10_000 },
    );
    expect(session.audit.list({ type: "approval.decided" }).items[0]?.metadata).toMatchObject({
      status: "approved",
      channel: "telegram",
    });
    expect(session.audit.list({ type: "approval.consumed" }).items[0]?.metadata).toMatchObject({
      channel: "telegram",
    });
    expect(session.audit.list({ type: "approval.decided" }).items[0]?.actor).toBe("user");
  });

  it("a decision through the use case as the web route calls it is audited with channel web", async () => {
    const { session } = await pausedForTelegram();
    const approval = session.services.repositories.approvals.listByStatus("pending", 10)[0];
    session.useCases.decideApproval(approval?.id ?? "", "reject", "user", "web");
    expect(session.audit.list({ type: "approval.decided" }).items[0]?.metadata).toMatchObject({
      status: "rejected",
      channel: "web",
    });
  });

  it("only tools whose summary shows every value qualify for Approve in Telegram; the default is no", () => {
    for (const toolId of ["schedule.cancel", "schedule.pause", "schedule.resume"]) {
      expect(isSummaryFullyShown(toolId), toolId).toBe(true);
    }
    for (const toolId of [
      "obsidian.create",
      "memory.remember",
      "schedule.create",
      "homeassistant.call_service",
      "some.unknown_tool",
    ]) {
      expect(isSummaryFullyShown(toolId), toolId).toBe(false);
    }
  });

  it("an obsidian.create approval (body shown as a size only) gets Reject and a web pointer, no Approve", async () => {
    const { bot } = await pausedForTelegram();
    const asked = bot.sent.find((message) => message.buttons.length > 0);
    expect(asked?.buttons.map((button) => button.text)).toEqual(["Reject"]);
    expect(asked?.text).toContain("Open the Anton web app");
  });

  it("an always-failing Telegram API does not loop through dead-letter notifications: the job count stays bounded", async () => {
    const { session, bot, stack } = await compose({ withNotifications: true });
    for (let index = 0; index < 4; index += 1) bot.failNext("sendMessage", 403);
    bot.failNext("sendMessage", 403);
    bot.failNext("sendMessage", 403);
    // A reminder-like notice for the bot: the channel enqueues a delivery job that fails for good.
    void stack.channel?.deliver(
      {
        id: "ntf_LOOPTEST1",
        seq: 1,
        kind: "reminder",
        title: "t",
        body: "b",
        link: null,
        occurrences: 1,
        createdAt: "2026-12-11T10:00:00.000Z",
        updatedAt: "2026-12-11T10:00:00.000Z",
        readAt: null,
      },
      "created",
    );
    await vi.waitFor(
      () => {
        const row = session.db
          .prepare(
            "SELECT count(*) AS n FROM jobs WHERE type = 'telegram.deliver' AND status = 'failed'",
          )
          .get() as { n: number };
        expect(row.n).toBe(1);
      },
      { timeout: 8000 },
    );
    // The dead letter notifies synchronously, so by now a loop would already have queued more.
    const jobs = session.db.prepare("SELECT type FROM jobs").all() as { type: string }[];
    expect(jobs.filter((job) => job.type === "telegram.deliver")).toHaveLength(1);
    expect(
      session.db.prepare("SELECT count(*) AS n FROM notifications WHERE kind = 'job_failed'").get(),
    ).toEqual({ n: 0 });
  });
});

async function pausedForTelegram(
  tool: { name: string; args: Record<string, string> } = {
    name: "obsidian.create",
    args: CREATE_ARGS as Record<string, string>,
  },
) {
  const stack = await compose();
  const { session, bot } = stack;
  session.provider.enqueue(requestsTool("call_1", tool.name, tool.args));
  session.provider.enqueue(textScript("done"));
  bot.push(
    textUpdate(
      1,
      OWNER,
      "save a note",
      {},
      { id: OWNER, type: "private" },
      Math.floor(Date.now() / 1000),
    ),
  );
  await vi.waitFor(
    () => {
      expect(bot.sent.some((message) => message.buttons.length > 0)).toBe(true);
    },
    { timeout: 8000 },
  );
  return stack;
}
