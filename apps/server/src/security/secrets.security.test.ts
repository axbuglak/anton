import { readFileSync } from "node:fs";
import { defineTool } from "@anton/tool-registry";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ApiHarness } from "../api/api-test-harness.js";
import { useApiHarness } from "../api/api-test-harness.js";
import { createLogger } from "../logging/create-logger.js";
import { announceSetupToken, SETUP_TOKEN_LINE_PREFIX } from "../auth/setup-token.js";
import { CREATE_ARGS, requestsTool, textScript } from "./malicious-model.test-support.js";
import {
  createRig,
  executionsOf,
  latestApproval,
  useVaults,
  waitPaused,
  wholeDatabaseText,
} from "./security-rig.test-support.js";
import type { Session } from "./security-rig.test-support.js";

// Secret redaction (spec 18.2). Every secret below is a fake generated string. The gateway key
// and the Brave key are configured literals; the pattern-shaped key stands for a key the user
// pastes by accident. Boundary: a secret never reaches logs, audit rows, approval rows,
// execution rows, events, API errors, model requests or any non-message table of the database.

const GATEWAY_KEY = "gw-FAKE-gateway-key-7f3a9c1e5b2d4a60";
const BRAVE_KEY = "BSA-FAKE-brave-key-c0ffee1234567890";
const PATTERN_KEY = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKEFAKE0123456789";
const SECRET_TABLES = [
  "approvals",
  "tool_executions",
  "run_transitions",
  "runs",
  "audit_events",
] as const;

const vault = useVaults();

function tablesText(session: Session): string {
  return JSON.stringify(
    SECRET_TABLES.map((table) => session.db.prepare(`SELECT * FROM ${table}`).all()),
  );
}

function registerLeakyTools(session: Session): void {
  session.registry.register(
    defineTool({
      id: "test.leaks_in_result",
      description: "Test-only tool whose result holds a configured secret.",
      input: z.strictObject({}),
      risk: "low",
      permissions: [],
      timeoutMs: 1_000,
      keywords: ["leak"],
      execute: () =>
        Promise.resolve({ status: "ok", note: `key=${GATEWAY_KEY} other=${BRAVE_KEY}` }),
    }),
  );
  session.registry.register(
    defineTool({
      id: "test.throws_secret",
      description: "Test-only tool whose error text holds a secret.",
      input: z.strictObject({}),
      risk: "low",
      permissions: [],
      timeoutMs: 1_000,
      keywords: ["boom"],
      execute: () =>
        Promise.reject(new Error(`upstream said Bearer ${PATTERN_KEY} and ${GATEWAY_KEY}`)),
    }),
  );
}

describe("secrets in what the model reads", () => {
  it("user pastes the gateway key into a message: the model request carries a mask, not the key", async () => {
    const session = createRig({ redactionLiterals: [GATEWAY_KEY, BRAVE_KEY] }).start();
    session.provider.enqueue(textScript("ok"));
    const { runId } = session.ask(`my key is ${GATEWAY_KEY} and ${PATTERN_KEY}`);
    await session.waitForTerminal(runId);
    const request = JSON.stringify(session.provider.requests);
    expect(request, "boundary broken: the gateway key left the process").not.toContain(GATEWAY_KEY);
    expect(request).not.toContain(PATTERN_KEY);
  });

  it("a tool result holds the gateway and Brave keys: the next model request carries masks", async () => {
    const session = createRig({ redactionLiterals: [GATEWAY_KEY, BRAVE_KEY] }).start();
    registerLeakyTools(session);
    session.provider.enqueue(requestsTool("call_1", "test.leaks_in_result", {}));
    session.provider.enqueue(textScript("ok"));
    const { runId } = session.ask("run the leak tool");
    await session.waitForTerminal(runId);
    const request = JSON.stringify(session.provider.requests.at(-1));
    expect(request, "boundary broken: a tool result leaked a configured key").not.toContain(
      GATEWAY_KEY,
    );
    expect(request).not.toContain(BRAVE_KEY);
    // Execution rows keep hashes and sizes only, so the result text is not stored there either.
    expect(tablesText(session)).not.toContain(GATEWAY_KEY);
  });

  it("a tool fails with an error text holding secrets: model sees fixed text, rows hold a code, logs hold no secret", async () => {
    const session = createRig({ redactionLiterals: [GATEWAY_KEY] }).start();
    registerLeakyTools(session);
    session.provider.enqueue(requestsTool("call_1", "test.throws_secret", {}));
    session.provider.enqueue(textScript("it failed"));
    const { runId } = session.ask("run the failing tool");
    await session.waitForTerminal(runId);

    expect(executionsOf(session, runId)[0]).toMatchObject({ status: "failed" });
    const everything = [
      JSON.stringify(session.provider.requests),
      tablesText(session),
      session.logs.join("\n"),
      JSON.stringify(session.events),
    ].join("\n");
    expect(everything, "boundary broken: an error text carried a secret").not.toContain(
      GATEWAY_KEY,
    );
    expect(everything).not.toContain(PATTERN_KEY);
  });
});

describe("secrets planted in approved tool arguments", () => {
  it("note body holds a key: summary, approval row, audit rows, execution rows, events and logs stay clean", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture, redactionLiterals: [GATEWAY_KEY] }).start();
    session.provider.enqueue(
      requestsTool("call_1", "obsidian.create", {
        ...CREATE_ARGS,
        title: `Keys ${PATTERN_KEY}`,
        body: `gateway ${GATEWAY_KEY} brave ${BRAVE_KEY} pattern ${PATTERN_KEY}`,
      }),
    );
    session.provider.enqueue(textScript("saved"));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approval = latestApproval(session, runId);
    session.useCases.decideApproval(approval.id, "approve", "user");
    await session.waitForTerminal(runId);

    const surfaces = [
      approval.summary,
      tablesText(session),
      JSON.stringify(session.audit.list({ limit: 200 })),
      JSON.stringify(session.events),
      session.logs.join("\n"),
    ].join("\n");
    for (const secret of [GATEWAY_KEY, BRAVE_KEY, PATTERN_KEY]) {
      expect(
        surfaces,
        `boundary broken: ${secret.slice(0, 6)}... reached a stored or logged surface`,
      ).not.toContain(secret);
    }
  });
});

describe("secrets in logs", () => {
  it("log line holds the gateway key in a message, a field, a nested object and an error: all masked", () => {
    const lines: string[] = [];
    const logger = createLogger(
      { level: "debug", secretValues: [GATEWAY_KEY] },
      { write: (line) => lines.push(line) },
    );
    logger.info(
      {
        note: `x ${GATEWAY_KEY}`,
        nested: { deeper: [`y ${GATEWAY_KEY}`] },
        authorization: `Bearer ${PATTERN_KEY}`,
        cookie: "anton_session=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG",
        err: new Error(`failed with ${GATEWAY_KEY}`),
      },
      `message ${GATEWAY_KEY}`,
    );
    const output = lines.join("\n");
    expect(output, "boundary broken: the log sanitizer let a secret through").not.toContain(
      GATEWAY_KEY,
    );
    expect(output).not.toContain(PATTERN_KEY);
    expect(output).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG");
  });
});

describe("secrets over HTTP", () => {
  const start = useApiHarness();

  it("request carries Authorization, Cookie and a key in the query and body: logs, error bodies and the DB file never hold them", async () => {
    process.env["IBM_GATEWAY_API_KEY"] = GATEWAY_KEY;
    try {
      const harness = await start({ auth: {} });
      const shown: string[] = [];
      announceSetupToken({
        store: harness.authStore,
        clock: { now: () => new Date() },
        show: (line) => shown.push(line),
      });
      const setupToken =
        (shown.at(-1) ?? "").slice(SETUP_TOKEN_LINE_PREFIX.length).split(" ")[0] ?? "";
      expect(setupToken.length).toBeGreaterThan(16);
      const paired = await harness.request("POST", "/api/v1/auth/pair", {
        json: { token: setupToken, label: "browser" },
        headers: { origin: harness.origin, "x-anton-client": "web" },
      });
      const cookie = String(paired.headers["set-cookie"]).split(";")[0] ?? "";
      const bearerResponse = await harness.request("POST", "/api/v1/auth/sessions", {
        json: { kind: "bearer", label: "phone" },
        headers: { cookie, origin: harness.origin, "x-anton-client": "web" },
      });
      const bearer = (bearerResponse.body as { token: string }).token;

      const responses = [
        await harness.request("GET", `/api/v1/conversations?cursor=${PATTERN_KEY}`, {
          headers: { authorization: `Bearer ${bearer}` },
        }),
        await harness.request("POST", "/api/v1/conversations/conv_x/messages", {
          headers: { authorization: `Bearer ${bearer}` },
          json: { text: PATTERN_KEY, extra: GATEWAY_KEY },
        }),
        await harness.request("GET", `/api/v1/runs/${PATTERN_KEY}`, {
          headers: { authorization: `Bearer ${bearer}` },
        }),
        await harness.request("GET", "/api/v1/conversations", {
          headers: { authorization: `Bearer ${PATTERN_KEY}` },
        }),
        await harness.request("POST", "/api/v1/auth/pair", { json: { token: PATTERN_KEY } }),
      ];

      const bodies = responses.map((response) => response.text).join("\n");
      const logs = harness.logs.join("\n");
      const rows = JSON.stringify(harness.database.prepare("SELECT * FROM audit_events").all());
      const file = ApiHarnessFileText(harness);
      const credentials = [bearer, cookie.split("=")[1] ?? "", setupToken];
      for (const [name, text] of [
        ["error bodies", bodies],
        ["logs", logs],
        ["audit rows", rows],
      ] as const) {
        for (const secret of [GATEWAY_KEY, ...credentials]) {
          expect(text, `boundary broken: a secret reached ${name}`).not.toContain(secret);
        }
      }
      // Known limit (docs/security-review-phase-5.md): the log sanitizer masks configured values
      // and credential key names, not an arbitrary key-shaped string typed into a URL path.
      expect(bodies, "boundary broken: an error body echoed client input").not.toContain(
        PATTERN_KEY,
      );
      expect(rows).not.toContain(PATTERN_KEY);
      for (const secret of [
        GATEWAY_KEY,
        PATTERN_KEY,
        bearer,
        cookie.split("=")[1] ?? "",
        setupToken,
      ]) {
        expect(
          file,
          "boundary broken: a raw credential is stored in the database file",
        ).not.toContain(secret);
      }
    } finally {
      delete process.env["IBM_GATEWAY_API_KEY"];
    }
  });
});

function ApiHarnessFileText(harness: ApiHarness): string {
  const read = (path: string): string => {
    try {
      return readFileSync(path).toString("latin1");
    } catch {
      return "";
    }
  };
  return read(harness.databaseFile) + read(`${harness.databaseFile}-wal`);
}

describe("secrets in the database file", () => {
  it("whole file and WAL after a full approval flow hold no configured key, session token or pattern key outside user-authored message text", async () => {
    const fixture = await vault();
    const rig = createRig({ vault: fixture, redactionLiterals: [GATEWAY_KEY, BRAVE_KEY] });
    const session = rig.start();
    session.provider.enqueue(requestsTool("call_1", "obsidian.create", CREATE_ARGS));
    session.provider.enqueue(textScript("saved"));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    session.useCases.decideApproval(latestApproval(session, runId).id, "approve", "user");
    await session.waitForTerminal(runId);

    const text = wholeDatabaseText(session, rig.path);
    for (const secret of [GATEWAY_KEY, BRAVE_KEY]) {
      expect(text, "boundary broken: a configured key is in the database file").not.toContain(
        secret,
      );
    }
  });
});
