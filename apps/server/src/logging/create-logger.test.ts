import { describe, expect, it } from "vitest";
import { createLogger } from "./create-logger.js";
import type { LogSink } from "./logger.js";
import { REDACTED } from "./redaction.js";

const FAKE_SECRET = "fake-secret-value-do-not-leak";

function createMemorySink(): { sink: LogSink; lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    sink: {
      write(line) {
        lines.push(line);
      },
    },
  };
}

function parseSingleLine(lines: string[]): Record<string, unknown> {
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] ?? "") as Record<string, unknown>;
}

describe("createLogger", () => {
  it("redacts apiKey and authorization fields", () => {
    const { sink, lines } = createMemorySink();
    const logger = createLogger({ level: "info" }, sink);

    logger.info({ apiKey: FAKE_SECRET, authorization: `Bearer ${FAKE_SECRET}`, user: "kept" }, "x");

    const entry = parseSingleLine(lines);
    expect(entry["apiKey"]).toBe(REDACTED);
    expect(entry["authorization"]).toBe(REDACTED);
    expect(entry["user"]).toBe("kept");
    expect(lines[0]).not.toContain(FAKE_SECRET);
  });

  it("redacts nested request headers", () => {
    const { sink, lines } = createMemorySink();
    const logger = createLogger({ level: "info" }, sink);

    logger.info(
      {
        req: {
          headers: {
            authorization: `Bearer ${FAKE_SECRET}`,
            cookie: FAKE_SECRET,
            "x-api-key": FAKE_SECRET,
            accept: "application/json",
          },
        },
      },
      "request",
    );

    expect(lines[0]).not.toContain(FAKE_SECRET);
    expect(lines[0]).toContain("application/json");
  });

  it("redacts prompt and note bodies by default", () => {
    const { sink, lines } = createMemorySink();
    const logger = createLogger({ level: "info" }, sink);

    logger.info({ prompt: FAKE_SECRET, noteBody: FAKE_SECRET, emailBody: FAKE_SECRET }, "x");

    expect(lines[0]).not.toContain(FAKE_SECRET);
  });

  it("carries request, run and correlation IDs on child loggers", () => {
    const { sink, lines } = createMemorySink();
    const logger = createLogger({ level: "info" }, sink);

    logger.child({ requestId: "req_1", runId: "run_1", correlationId: "cor_1" }).info({}, "hello");

    expect(parseSingleLine(lines)).toMatchObject({
      requestId: "req_1",
      runId: "run_1",
      correlationId: "cor_1",
      msg: "hello",
    });
  });

  it("writes level names and UTC ISO timestamps", () => {
    const { sink, lines } = createMemorySink();

    createLogger({ level: "info" }, sink).warn({}, "x");

    const entry = parseSingleLine(lines);
    expect(entry["level"]).toBe("warn");
    expect(String(entry["time"])).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
  });

  it("drops messages below the configured level", () => {
    const { sink, lines } = createMemorySink();

    createLogger({ level: "warn" }, sink).info({}, "ignored");

    expect(lines).toHaveLength(0);
  });

  describe("attacks on redaction", () => {
    it("secret hidden in a mixed-case key (Authorization, API_KEY, Api-Key)", () => {
      const { sink, lines } = createMemorySink();

      createLogger({ level: "info" }, sink).info(
        { Authorization: FAKE_SECRET, API_KEY: FAKE_SECRET, "Api-Key": FAKE_SECRET },
        "x",
      );

      expect(lines[0]).not.toContain(FAKE_SECRET);
    });

    it("secret buried deeper than the old three-level redaction limit", () => {
      const { sink, lines } = createMemorySink();

      createLogger({ level: "info" }, sink).info(
        { a: { b: { c: { d: { e: { apiKey: FAKE_SECRET } } } } } },
        "x",
      );

      expect(lines[0]).not.toContain(FAKE_SECRET);
    });

    it("secret value inside a thrown error's message and stack", () => {
      const { sink, lines } = createMemorySink();
      const logger = createLogger({ level: "info", secretValues: [FAKE_SECRET] }, sink);

      logger.error({ err: new Error(`db password=${FAKE_SECRET}`) }, "request failed");

      expect(lines[0]).not.toContain(FAKE_SECRET);
    });

    it("secret value inside the log message itself", () => {
      const { sink, lines } = createMemorySink();
      const logger = createLogger({ level: "info", secretValues: [FAKE_SECRET] }, sink);

      logger.info({}, `calling gateway with ${FAKE_SECRET}`);

      expect(lines[0]).not.toContain(FAKE_SECRET);
    });

    it("request headers on Fastify's own request log lines keep method and URL", () => {
      const { sink, lines } = createMemorySink();

      createLogger({ level: "info" }, sink).info(
        { req: { method: "GET", url: "/api/v1/health", headers: { authorization: FAKE_SECRET } } },
        "incoming request",
      );

      const entry = parseSingleLine(lines) as { req: { method: string; url: string } };
      expect(entry.req.method).toBe("GET");
      expect(entry.req.url).toBe("/api/v1/health");
      expect(lines[0]).not.toContain(FAKE_SECRET);
    });
  });
});
