import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IntegrationConfigError } from "@anton/tool-registry";
import { afterEach, describe, expect, it } from "vitest";
import {
  homeAssistantConfigSchema,
  isPrivateHost,
  loadHomeAssistantConfig,
  toWebSocketUrl,
} from "./config.js";
import { TEST_TOKEN } from "./testing/fake-home-assistant.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fileWith(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "anton-ha-"));
  dirs.push(dir);
  const path = join(dir, "ha.json");
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
}

describe("Home Assistant URL", () => {
  it.each([
    ["https://ha.example.com", "wss://ha.example.com/api/websocket"],
    ["wss://ha.example.com:8123", "wss://ha.example.com:8123/api/websocket"],
    ["http://192.168.1.20:8123", "ws://192.168.1.20:8123/api/websocket"],
    ["ws://homeassistant.local:8123/", "ws://homeassistant.local:8123/api/websocket"],
    ["http://127.0.0.1:8123", "ws://127.0.0.1:8123/api/websocket"],
    ["http://homeassistant:8123", "ws://homeassistant:8123/api/websocket"],
  ])("accepts %s", (input, expected) => {
    expect(toWebSocketUrl(input)).toBe(expected);
  });

  it.each([
    "ftp://ha.example.com",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "https://user:pass@ha.example.com",
    "https://:secret@ha.example.com",
    "https://ha.example.com/other/path",
    "https://ha.example.com/?token=1",
    "https://ha.example.com/#frag",
    "http://ha.example.com",
    "ws://8.8.8.8:8123",
    "http://172.32.0.1",
    "not a url",
    "",
  ])("refuses %s", (input) => {
    expect(toWebSocketUrl(input)).toBeUndefined();
  });

  it("a clear-text socket is allowed for private hosts only", () => {
    expect(isPrivateHost("10.0.0.5")).toBe(true);
    expect(isPrivateHost("172.16.0.1")).toBe(true);
    expect(isPrivateHost("[::1]")).toBe(true);
    expect(isPrivateHost("fd12:3456::1")).toBe(true);
    expect(isPrivateHost("example.com")).toBe(false);
    expect(isPrivateHost("1.1.1.1")).toBe(false);
  });
});

describe("Home Assistant config", () => {
  const base = {
    url: "https://ha.example.com",
    token: TEST_TOKEN,
    entities: { "light.kitchen": { read: true, services: ["turn_on"] } },
  };

  it("accepts a valid config", () => {
    expect(homeAssistantConfigSchema.safeParse(base).success).toBe(true);
  });

  it.each([
    ["an unknown field", { ...base, extra: 1 }],
    ["a token with a space", { ...base, token: "has a space 0123456789" }],
    ["a short token", { ...base, token: "short" }],
    ["a bad entity id", { ...base, entities: { "Light.Kitchen": { read: true } } }],
    ["an id without a domain", { ...base, entities: { kitchen: { read: true } } }],
    ["a bad service name", { ...base, entities: { "light.k": { services: ["Turn On"] } } }],
    ["an unknown entity field", { ...base, entities: { "light.k": { admin: true } } }],
    [
      "a rule on an entity that is not readable",
      { ...base, notify: [{ id: "r1", entityId: "sensor.x", above: 1 }] },
    ],
  ])("rejects %s", (_name, config) => {
    expect(homeAssistantConfigSchema.safeParse(config).success).toBe(false);
  });

  it("a rule needs exactly one condition", () => {
    const entities = { "sensor.t": { read: true, services: [] } };
    const rule = { id: "hot", entityId: "sensor.t" };
    for (const condition of [{}, { above: 1, below: 0 }]) {
      expect(
        homeAssistantConfigSchema.safeParse({
          ...base,
          entities,
          notify: [{ ...rule, ...condition }],
        }).success,
      ).toBe(false);
    }
    expect(
      homeAssistantConfigSchema.safeParse({ ...base, entities, notify: [{ ...rule, above: 30 }] })
        .success,
    ).toBe(true);
  });
});

describe("loading the config", () => {
  const env = { url: "https://ha.example.com", token: TEST_TOKEN, configFile: undefined };

  it("is not configured without a URL, a token or any entity", async () => {
    expect(
      await loadHomeAssistantConfig({ ...env, url: undefined, allowedEntities: ["light.a"] }),
    ).toBeUndefined();
    expect(
      await loadHomeAssistantConfig({ ...env, token: undefined, allowedEntities: ["light.a"] }),
    ).toBeUndefined();
    expect(await loadHomeAssistantConfig({ ...env, allowedEntities: [] })).toBeUndefined();
  });

  it("the plain list gives read-only entities", async () => {
    const loaded = await loadHomeAssistantConfig({ ...env, allowedEntities: ["sensor.t"] });
    expect(loaded).toMatchObject({ entities: { "sensor.t": { read: true, services: [] } } });
  });

  it("the file adds services and wins over the list", async () => {
    const configFile = fileWith({
      version: 1,
      entities: { "light.kitchen": { read: true, services: ["turn_on", "turn_off"] } },
    });
    const loaded = await loadHomeAssistantConfig({
      ...env,
      configFile,
      allowedEntities: ["light.kitchen", "sensor.t"],
    });
    expect(loaded).toMatchObject({
      entities: {
        "light.kitchen": { services: ["turn_on", "turn_off"] },
        "sensor.t": { services: [] },
      },
    });
  });

  it("a bad file stops the start with field names only, never a value", async () => {
    const secret = "canary-value-98765";
    for (const content of [
      "{ not json",
      { version: 2, entities: {} },
      { version: 1, entities: { [secret]: { read: true } } },
      { version: 1, entities: {}, unknown: secret },
    ]) {
      const error = await loadHomeAssistantConfig({
        ...env,
        configFile: fileWith(content),
        allowedEntities: [],
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(IntegrationConfigError);
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(secret);
    }
  });

  it("a missing or huge file is refused", async () => {
    await expect(
      loadHomeAssistantConfig({ ...env, configFile: "/nonexistent/ha.json", allowedEntities: [] }),
    ).rejects.toBeInstanceOf(IntegrationConfigError);
    await expect(
      loadHomeAssistantConfig({
        ...env,
        configFile: fileWith("x".repeat(70_000)),
        allowedEntities: [],
      }),
    ).rejects.toBeInstanceOf(IntegrationConfigError);
  });
});
