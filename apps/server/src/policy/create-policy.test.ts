import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PolicyConfigError } from "@anton/policy";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../config/app-config.js";
import { loadConfig } from "../config/load-config.js";
import { createFolderRules, createServerPolicy } from "./create-policy.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function configWith(env: Record<string, string>): AppConfig {
  return loadConfig({ ANTON_DATABASE_PATH: ":memory:", ...env });
}

function policyFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "anton-policy-"));
  dirs.push(dir);
  const path = join(dir, "policy.json");
  writeFileSync(path, content);
  return path;
}

const CREATE = {
  id: "obsidian.create",
  risk: "medium",
  permissions: ["files.write"],
  enabled: true,
} as const;
const REMEMBER = {
  id: "memory.remember",
  risk: "medium",
  permissions: ["memory.write"],
  enabled: true,
} as const;
const SEARCH = {
  id: "obsidian.search",
  risk: "low",
  permissions: ["memory.read"],
  enabled: true,
} as const;

describe("createServerPolicy", () => {
  const writable = {
    OBSIDIAN_VAULT_PATH: "/tmp/anton-test-vault",
    OBSIDIAN_WRITE_ENABLED: "true",
    OBSIDIAN_WRITABLE_FOLDERS: "Anton/Inbox",
  };

  it("makes obsidian.create and memory.remember require approval by default", () => {
    const policy = createServerPolicy(configWith(writable));

    expect(policy.evaluate({ tool: CREATE, input: { folder: "Anton/Inbox" } })).toEqual({
      decision: "require_approval",
      reason: "medium_risk_needs_approval",
    });
    expect(policy.evaluate({ tool: REMEMBER, input: {} })).toEqual({
      decision: "require_approval",
      reason: "medium_risk_needs_approval",
    });
    expect(policy.evaluate({ tool: SEARCH, input: {} }).decision).toBe("allow");
  });

  it("denies obsidian.create for any folder outside OBSIDIAN_WRITABLE_FOLDERS", () => {
    const policy = createServerPolicy(configWith(writable));

    for (const folder of ["Notes", "Anton/Other", "Anton/../Notes", "/etc", "anton/inbox"]) {
      expect(policy.evaluate({ tool: CREATE, input: { folder } }).decision).toBe("deny");
    }
  });

  it("denies obsidian.create altogether when writes are off, whatever the file says", () => {
    const path = policyFile('{"version":1,"tools":{"obsidian.create":"allow"}}');
    const policy = createServerPolicy(
      configWith({ OBSIDIAN_VAULT_PATH: "/tmp/anton-test-vault", ANTON_POLICY_FILE: path }),
    );

    expect(policy.evaluate({ tool: CREATE, input: { folder: "Anton/Inbox" } })).toEqual({
      decision: "deny",
      reason: "folder_not_allowed",
    });
  });

  it("applies an override from the user's file but keeps the folder rule", () => {
    const path = policyFile('{"version":1,"tools":{"obsidian.create":"allow"}}');
    const policy = createServerPolicy(configWith({ ...writable, ANTON_POLICY_FILE: path }));

    expect(policy.evaluate({ tool: CREATE, input: { folder: "Anton/Inbox" } }).decision).toBe(
      "allow",
    );
    expect(policy.evaluate({ tool: CREATE, input: { folder: "Notes" } }).decision).toBe("deny");
  });

  it.each([
    ["a missing file", () => join(tmpdir(), "anton-missing-policy.json")],
    ["invalid JSON", () => policyFile("{")],
    ["an unknown key", () => policyFile('{"version":1,"oops":true}')],
  ])("refuses to build with %s (fail closed)", (_name, makePath) => {
    expect(() => createServerPolicy(configWith({ ANTON_POLICY_FILE: makePath() }))).toThrow(
      PolicyConfigError,
    );
  });

  it("declares exactly one folder rule, on the folder argument of obsidian.create", () => {
    expect(createFolderRules(configWith(writable))).toEqual([
      { toolId: "obsidian.create", argument: "folder", allowedFolders: ["Anton/Inbox"] },
    ]);
    expect(createFolderRules(configWith({}))[0]?.allowedFolders).toEqual([]);
  });
});
