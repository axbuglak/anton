import { describe, expect, it } from "vitest";
import { AuditError, integrationResourceId, validateNewAuditEvent } from "./audit.js";

const HASH = "a".repeat(64);

function toggled(metadata: Record<string, unknown>, resourceId = integrationResourceId("native")) {
  return validateNewAuditEvent({
    type: "integration.toggled",
    actor: "user",
    resourceType: "integration",
    resourceId,
    metadata: metadata as Record<string, string | number | boolean>,
  });
}

describe("integration audit events (strict schema)", () => {
  it("accepts ids and flags, and the toolId is optional", () => {
    expect(toggled({ integrationId: "mcp.fake", enabled: false }).metadata).toEqual({
      integrationId: "mcp.fake",
      enabled: false,
    });
    expect(
      toggled({ integrationId: "native", toolId: "system.get_time", enabled: true }),
    ).toBeDefined();
  });

  it("refuses an unknown key, free text, a wrong type and a missing key", () => {
    for (const bad of [
      { integrationId: "native", enabled: true, note: "x" },
      { integrationId: "Not A Slug!", enabled: true },
      { integrationId: "native", enabled: "yes" },
      { integrationId: "native" },
      { integrationId: "native", toolId: "has space", enabled: true },
    ]) {
      expect(() => toggled(bad), JSON.stringify(bad)).toThrow(AuditError);
    }
  });

  it("pin decisions carry a closed decision, a hash and a count, and no tool name", () => {
    const base = {
      type: "integration.pin_decided" as const,
      actor: "user" as const,
      resourceType: "integration" as const,
      resourceId: integrationResourceId("mcp.fake"),
    };
    expect(
      validateNewAuditEvent({
        ...base,
        metadata: {
          integrationId: "mcp.fake",
          decision: "approved",
          toolListHash: HASH,
          toolCount: 2,
        },
      }),
    ).toBeDefined();
    for (const metadata of [
      { integrationId: "mcp.fake", decision: "maybe", toolListHash: HASH, toolCount: 2 },
      { integrationId: "mcp.fake", decision: "approved", toolListHash: "x", toolCount: 2 },
      {
        integrationId: "mcp.fake",
        decision: "approved",
        toolListHash: HASH,
        toolCount: 2,
        toolName: "echo",
      },
    ]) {
      expect(() => validateNewAuditEvent({ ...base, metadata })).toThrow(AuditError);
    }
  });

  it("the resource id is stable, plain alphanumeric and differs per integration", () => {
    expect(integrationResourceId("mcp.fake")).toBe(integrationResourceId("mcp.fake"));
    expect(integrationResourceId("mcp.fake")).not.toBe(integrationResourceId("mcp.fake2"));
    expect(integrationResourceId("mcp.a-b_c")).toMatch(/^intg_[0-9a-f]{16}$/);
  });

  it("sender rejections carry a closed source and reason and an optional keyed hash, nothing else", () => {
    const base = {
      type: "integration.sender_rejected" as const,
      actor: "system" as const,
      resourceType: "integration" as const,
      resourceId: integrationResourceId("telegram"),
    };
    const ok = { integrationId: "telegram", source: "message", reason: "user_not_allowed" };
    expect(validateNewAuditEvent({ ...base, metadata: { ...ok, senderHash: HASH } })).toBeDefined();
    expect(validateNewAuditEvent({ ...base, metadata: ok })).toBeDefined();
    for (const metadata of [
      { ...ok, senderId: "4242" },
      { ...ok, text: "hello" },
      { ...ok, senderName: "Eve" },
      { ...ok, source: "voice" },
      { ...ok, reason: "because" },
      { ...ok, senderHash: "4242" },
      { source: "message", reason: "user_not_allowed" },
    ]) {
      expect(() => validateNewAuditEvent({ ...base, metadata }), JSON.stringify(metadata)).toThrow(
        AuditError,
      );
    }
  });

  it("approval decisions carry an optional closed channel", () => {
    const base = {
      type: "approval.decided" as const,
      actor: "user" as const,
      resourceType: "approval" as const,
      resourceId: "apr_ABC123",
    };
    const meta = { toolId: "obsidian.create", argumentsHash: HASH, status: "approved" };
    expect(validateNewAuditEvent({ ...base, metadata: meta })).toBeDefined();
    for (const channel of ["web", "telegram"]) {
      expect(validateNewAuditEvent({ ...base, metadata: { ...meta, channel } })).toBeDefined();
    }
    expect(() => validateNewAuditEvent({ ...base, metadata: { ...meta, channel: "sms" } })).toThrow(
      AuditError,
    );
  });
});
