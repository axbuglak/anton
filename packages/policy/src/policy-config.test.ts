import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadPolicyConfig } from "./load-policy-config.js";
import {
  DEFAULT_POLICY_CONFIG,
  MAX_POLICY_FILE_BYTES,
  PolicyConfigError,
  parsePolicyConfig,
} from "./policy-config.js";

const SECRET = "SECRET-MARKER-9f3a";

function codeOf(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    return error instanceof PolicyConfigError ? error.code : `other:${String(error)}`;
  }
  return undefined;
}

describe("parsePolicyConfig", () => {
  it("applies the defaults to a minimal file", () => {
    expect(parsePolicyConfig('{"version":1}')).toEqual({
      version: 1,
      mediumRisk: "require_approval",
      highRiskEnabled: false,
      permissions: {},
      tools: {},
      folders: {},
    });
    expect(DEFAULT_POLICY_CONFIG.mediumRisk).toBe("require_approval");
    expect(DEFAULT_POLICY_CONFIG.highRiskEnabled).toBe(false);
  });

  it("returns a frozen object", () => {
    expect(Object.isFrozen(parsePolicyConfig('{"version":1}'))).toBe(true);
    expect(Object.isFrozen(DEFAULT_POLICY_CONFIG)).toBe(true);
  });

  it("accepts a full file", () => {
    const config = parsePolicyConfig(
      JSON.stringify({
        version: 1,
        mediumRisk: "deny",
        highRiskEnabled: true,
        permissions: { "files.write": "require_approval", "memory.write": "deny" },
        tools: { "obsidian.create": "allow", "memory.remember": "deny" },
        folders: { "obsidian.create": ["Anton/Inbox"] },
      }),
    );

    expect(config.mediumRisk).toBe("deny");
    expect(config.tools["obsidian.create"]).toBe("allow");
  });

  it.each([
    ["not JSON", "{", "invalid_json"],
    ["an empty file", "", "invalid_json"],
    ["a JSON array", "[]", "invalid_config"],
    ["null", "null", "invalid_config"],
    ["a missing version", "{}", "invalid_config"],
    ["another version", '{"version":2}', "invalid_config"],
    ["an unknown top-level key", '{"version":1,"mediumRsk":"allow"}', "invalid_config"],
    ["an unknown decision", '{"version":1,"mediumRisk":"maybe"}', "invalid_config"],
    [
      "a permission that can only tighten set to allow",
      '{"version":1,"permissions":{"files.write":"allow"}}',
      "invalid_config",
    ],
    [
      "an unknown permission",
      '{"version":1,"permissions":{"files.delete":"deny"}}',
      "invalid_config",
    ],
    ["a bad tool id", '{"version":1,"tools":{"Bad Tool":"allow"}}', "invalid_config"],
    ["a proto tool id", '{"version":1,"tools":{"__proto__":"allow"}}', "invalid_config"],
    ["a non-boolean switch", '{"version":1,"highRiskEnabled":"yes"}', "invalid_config"],
    [
      "a traversal folder",
      '{"version":1,"folders":{"obsidian.create":["../x"]}}',
      "invalid_config",
    ],
    ["an empty folder", '{"version":1,"folders":{"obsidian.create":[""]}}', "invalid_config"],
    ["a dot folder", '{"version":1,"folders":{"obsidian.create":["."]}}', "invalid_config"],
    [
      "too many folders",
      JSON.stringify({
        version: 1,
        folders: { "a.b": Array.from({ length: 11 }, (_, i) => `Anton/f${String(i)}`) },
      }),
      "invalid_config",
    ],
    ["a too large file", " ".repeat(MAX_POLICY_FILE_BYTES + 1), "too_large"],
  ])("refuses %s", (_name, text, code) => {
    expect(codeOf(() => parsePolicyConfig(text))).toBe(code);
  });

  it("never echoes a value in the error", () => {
    let message = "";
    try {
      parsePolicyConfig(`{"version":1,"mediumRisk":"${SECRET}"}`);
    } catch (error) {
      message = JSON.stringify(error) + (error as Error).message;
      message += (error as PolicyConfigError).paths.join(",");
    }

    expect(message).not.toContain(SECRET);
    expect(message).toContain("mediumRisk");
  });

  it("never prints a user-typed key, only fixed names and positions", () => {
    const secretKey = "sk-live-0123456789abcdefSECRET";
    const attempts = [
      `{"version":1,"${secretKey}":true}`,
      `{"version":1,"tools":{"${secretKey}":"allow"}}`,
      `{"version":1,"folders":{"${secretKey}":["Anton"]}}`,
      `{"version":1,"permissions":{"${secretKey}":"deny"}}`,
      `{"version":1,"folders":{"a.b":["../${secretKey}"]}}`,
    ];

    for (const text of attempts) {
      let printed = "";
      try {
        parsePolicyConfig(text);
      } catch (error) {
        const failure = error as PolicyConfigError;
        printed = [failure.message, ...failure.paths, JSON.stringify(failure)].join("|");
      }
      expect(printed).not.toBe("");
      expect(printed).not.toContain(secretKey);
      expect(printed).not.toContain("SECRET");
    }
  });

  it("keeps fixed schema names and array positions in the printed paths", () => {
    let paths: readonly string[] = [];
    try {
      parsePolicyConfig('{"version":1,"folders":{"a.b":["ok","../x"]}}');
    } catch (error) {
      paths = (error as PolicyConfigError).paths;
    }

    expect(paths).toEqual(["folders.<key>.1"]);
  });

  it("turns very deep nesting that fits the size cap into a PolicyConfigError", () => {
    // About 30,000 levels is the most a 64 KiB file can hold, and it overflows a naive recursion.
    const depth = 30_000;
    for (const text of [
      `{"version":1,"x":${"[".repeat(depth)}${"]".repeat(depth)}}`,
      `{"version":1,"x":${"[".repeat(depth)}`,
      "[".repeat(MAX_POLICY_FILE_BYTES),
    ]) {
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(MAX_POLICY_FILE_BYTES);
      expect(codeOf(() => parsePolicyConfig(text))).toMatch(/^(invalid_json|invalid_config)$/);
    }
  });

  it("refuses nesting beyond the size cap as too large", () => {
    expect(codeOf(() => parsePolicyConfig("[".repeat(200_000)))).toBe("too_large");
  });

  it("finds a __proto__ key nested deep without recursing", () => {
    let nested = '{"__proto__":1}';
    for (let level = 0; level < 5000; level += 1) nested = `[${nested}]`;

    expect(codeOf(() => parsePolicyConfig(`{"version":1,"x":${nested}}`))).toBe("invalid_config");
  });

  it("counts bytes, not UTF-16 units, against the size cap", () => {
    // 'é' is one UTF-16 unit and two bytes: this text is under the cap in units, over it in bytes.
    const padding = "é".repeat(MAX_POLICY_FILE_BYTES / 2 + 1);
    const text = `{"version":1,"x":"${padding}"}`;

    expect(text.length).toBeLessThan(MAX_POLICY_FILE_BYTES + 100);
    expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(MAX_POLICY_FILE_BYTES);
    expect(codeOf(() => parsePolicyConfig(text))).toBe("too_large");
  });
});

describe("loadPolicyConfig", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function fileWith(content: string): string {
    const dir = mkdtempSync(join(tmpdir(), "anton-policy-"));
    dirs.push(dir);
    const path = join(dir, "policy.json");
    writeFileSync(path, content);
    return path;
  }

  it("returns the defaults without a path", () => {
    expect(loadPolicyConfig(undefined)).toBe(DEFAULT_POLICY_CONFIG);
  });

  it("reads and validates a file", () => {
    expect(loadPolicyConfig(fileWith('{"version":1,"mediumRisk":"deny"}')).mediumRisk).toBe("deny");
  });

  it("fails closed on a missing file, never falling back to the defaults", () => {
    expect(codeOf(() => loadPolicyConfig(join(tmpdir(), "anton-no-such-policy.json")))).toBe(
      "unreadable",
    );
  });

  it("fails closed on a directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "anton-policy-"));
    dirs.push(dir);

    expect(codeOf(() => loadPolicyConfig(dir))).toBe("unreadable");
  });

  it("fails closed on an invalid file and an oversized file", () => {
    expect(codeOf(() => loadPolicyConfig(fileWith("{")))).toBe("invalid_json");
    expect(codeOf(() => loadPolicyConfig(fileWith('{"version":3}')))).toBe("invalid_config");
    expect(codeOf(() => loadPolicyConfig(fileWith(" ".repeat(MAX_POLICY_FILE_BYTES + 1))))).toBe(
      "too_large",
    );
  });

  it("fails closed on a FIFO without hanging", () => {
    const dir = mkdtempSync(join(tmpdir(), "anton-policy-"));
    dirs.push(dir);
    const fifo = join(dir, "policy.fifo");
    execFileSync("mkfifo", [fifo]);

    expect(codeOf(() => loadPolicyConfig(fifo))).toBe("unreadable");
  });

  it.each(["/dev/zero", "/dev/null", "/dev/urandom"])("fails closed on the device %s", (device) => {
    // Never reads without bound: /dev/zero would otherwise fill memory.
    expect(codeOf(() => loadPolicyConfig(device))).toBe("unreadable");
  });

  it("follows a symlink to a regular file, and refuses one to a device", () => {
    const dir = mkdtempSync(join(tmpdir(), "anton-policy-"));
    dirs.push(dir);
    const target = fileWith('{"version":1,"mediumRisk":"deny"}');
    const good = join(dir, "good.json");
    const bad = join(dir, "bad.json");
    symlinkSync(target, good);
    symlinkSync("/dev/zero", bad);

    expect(loadPolicyConfig(good).mediumRisk).toBe("deny");
    expect(codeOf(() => loadPolicyConfig(bad))).toBe("unreadable");
  });

  it("enforces the size cap on the bytes read, at exactly the limit and one over", () => {
    const base = '{"version":1,"x":""}';
    const atLimit = base.replace('""', `"${"a".repeat(MAX_POLICY_FILE_BYTES - base.length)}"`);

    expect(Buffer.byteLength(atLimit)).toBe(MAX_POLICY_FILE_BYTES);
    // At the cap it is read in full and then refused by the schema (unknown key), not as too large.
    expect(codeOf(() => loadPolicyConfig(fileWith(atLimit)))).toBe("invalid_config");
    expect(codeOf(() => loadPolicyConfig(fileWith(`${atLimit} `)))).toBe("too_large");
  });

  it("refuses a file that grew past the cap after it was opened", () => {
    const path = fileWith('{"version":1}');
    appendFileSync(path, " ".repeat(MAX_POLICY_FILE_BYTES + 10));

    expect(codeOf(() => loadPolicyConfig(path))).toBe("too_large");
  });

  it("counts a multi-byte file in bytes", () => {
    const text = `{"version":1,"x":"${"é".repeat(MAX_POLICY_FILE_BYTES / 2 + 1)}"}`;

    expect(codeOf(() => loadPolicyConfig(fileWith(text)))).toBe("too_large");
  });

  it("does not put the file path or content in the error", () => {
    const path = fileWith(`{"version":1,"mediumRisk":"${SECRET}"}`);
    let text = "";
    try {
      loadPolicyConfig(path);
    } catch (error) {
      text = (error as Error).message + JSON.stringify(error);
    }

    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(path);
  });
});
