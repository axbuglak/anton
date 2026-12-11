import { publicReadinessSchema, systemStatusSchema, type SystemStatus } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { systemApiFor } from "../system/system-rig.test-support.js";
import { useApiHarness } from "./api-test-harness.js";

const start = useApiHarness();

describe("GET /api/v1/ready and /api/v1/system/status", () => {
  it("answers 200 with the closed readiness body, and nothing else", async () => {
    const harness = await start({ system: systemApiFor });
    const response = await harness.request("GET", "/api/v1/ready");
    expect(response.status).toBe(200);
    expect(publicReadinessSchema.parse(response.body)).toEqual({ status: "ready" });
    expect((await harness.request("HEAD", "/api/v1/ready")).status).toBe(200);
  });

  it("flips to 503 when the database is unavailable, with no error text", async () => {
    const harness = await start({ system: systemApiFor });
    harness.database.close();
    const response = await harness.request("GET", "/api/v1/ready");
    expect(response.status).toBe(503);
    // The public body never says which check failed.
    expect(publicReadinessSchema.parse(response.body)).toEqual({ status: "not_ready" });
    expect(response.text).not.toMatch(/sqlite|error|database is|closed/i);
  });

  it("serves a status that matches the strict schema and holds no path, secret or version string beyond the build", async () => {
    const harness = await start({ system: systemApiFor });
    harness.database
      .prepare(
        "INSERT INTO jobs (id, type, payload, payload_hash, status, scheduled_at, attempts, max_attempts, replay_safe, created_at, updated_at, finished_at, last_error_code) VALUES ('job_1', 'x', '{}', ?, 'failed', ?, 1, 1, 0, ?, ?, ?, 'handler_error')",
      )
      .run(
        "0".repeat(64),
        new Date().toISOString(),
        new Date().toISOString(),
        new Date().toISOString(),
        new Date().toISOString(),
      );
    const response = await harness.request("GET", "/api/v1/system/status");
    expect(response.status).toBe(200);
    const status = systemStatusSchema.parse(response.body);
    expect(status.jobs.byStatus.failed).toBe(1);
    expect(status.jobs.deadLettersLast24h).toBe(1);
    expect(status.schemaVersion).toBeGreaterThan(0);
    // The per-check detail lives here, behind authentication.
    expect(status.readiness.checks.database).toBe("ok");
    expect(status.memory.rssBytes).toBeGreaterThan(0);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.text).not.toMatch(/\/(tmp|var|Users|home)\b/);
  });

  it("requires a session for the status in required mode, while /ready stays public", async () => {
    const harness = await start({ system: systemApiFor, auth: {} });
    expect((await harness.request("GET", "/api/v1/system/status")).status).toBe(401);
    expect((await harness.request("GET", "/api/v1/ready")).status).toBe(200);
  });

  it("fails closed with a 500 and a fixed log code when the status diverges from its schema", async () => {
    const codes: string[] = [];
    const harness = await start({
      system: (database) => ({
        ...systemApiFor(database),
        status: () => ({ uptimeSeconds: -1, secret: "/etc/passwd" }) as unknown as SystemStatus,
        onError: (code) => codes.push(code),
      }),
    });
    const response = await harness.request("GET", "/api/v1/system/status");
    expect(response.status).toBe(500);
    expect(response.text).not.toContain("passwd");
    expect(codes).toEqual(["system_status_invalid"]);
  });
});
