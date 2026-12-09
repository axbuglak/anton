import {
  PERMISSIONS,
  POLICY_DECISIONS,
  POLICY_REASON_CODES,
  RISK_LEVELS,
  isPolicyDecisionKind,
  isPolicyReasonCode,
} from "@anton/domain";
import type { Permission, PolicyOutcome, RiskLevel } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY_CONFIG, parsePolicyConfig } from "./policy-config.js";
import type { PolicyConfig } from "./policy-config.js";
import { DEFAULT_POLICY_RULES, createPolicyEngine } from "./policy-engine.js";
import type { FolderRule, PolicyRule, PolicyToolFacts } from "./policy-engine.js";

function tool(overrides: Partial<PolicyToolFacts> = {}): PolicyToolFacts {
  return { id: "test.tool", risk: "low", permissions: [], enabled: true, ...overrides };
}

function config(partial: Record<string, unknown> = {}): PolicyConfig {
  return parsePolicyConfig(JSON.stringify({ version: 1, ...partial }));
}

function decide(
  facts: PolicyToolFacts,
  options: { config?: PolicyConfig; folderRules?: FolderRule[]; input?: unknown } = {},
): PolicyOutcome {
  return createPolicyEngine({
    config: options.config ?? DEFAULT_POLICY_CONFIG,
    ...(options.folderRules === undefined ? {} : { folderRules: options.folderRules }),
  }).evaluate({ tool: facts, input: options.input ?? {} });
}

const ALLOW_LOW = { decision: "allow", reason: "low_risk_allowed" };

describe("defaults by risk and permission (spec 9.4)", () => {
  const NON_EXECUTE = PERMISSIONS.filter((permission) => permission !== "system.execute");
  const EXPECTED: Record<RiskLevel, PolicyOutcome> = {
    low: ALLOW_LOW as PolicyOutcome,
    medium: { decision: "require_approval", reason: "medium_risk_needs_approval" },
    high: { decision: "deny", reason: "high_risk_blocked" },
  };
  const cases = RISK_LEVELS.flatMap((risk) =>
    NON_EXECUTE.map((permission) => ({ risk, permission })),
  );

  it.each(cases)("$risk risk with $permission", ({ risk, permission }) => {
    expect(decide(tool({ risk, permissions: [permission] }))).toEqual(EXPECTED[risk]);
  });

  it.each(RISK_LEVELS)("%s risk with no permission", (risk) => {
    expect(decide(tool({ risk }))).toEqual(EXPECTED[risk]);
  });

  it.each(RISK_LEVELS)("%s risk with several permissions", (risk) => {
    expect(decide(tool({ risk, permissions: ["memory.read", "files.read"] }))).toEqual(
      EXPECTED[risk],
    );
  });
});

describe("system.execute is always denied", () => {
  const strongest = config({
    mediumRisk: "allow",
    highRiskEnabled: true,
    tools: { "test.tool": "allow" },
  });

  it.each(RISK_LEVELS)("at %s risk, even when the file allows everything", (risk) => {
    expect(
      decide(tool({ risk, permissions: ["memory.read", "system.execute"] }), { config: strongest }),
    ).toEqual({ decision: "deny", reason: "system_execute_denied" });
  });
});

describe("a disabled tool", () => {
  it.each(RISK_LEVELS)("is denied at %s risk, even with an allow override", (risk) => {
    expect(
      decide(tool({ risk, enabled: false }), {
        config: config({ tools: { "test.tool": "allow" }, mediumRisk: "allow" }),
      }),
    ).toEqual({ decision: "deny", reason: "tool_disabled" });
  });
});

describe("medium risk setting", () => {
  it.each([
    ["allow", { decision: "allow", reason: "medium_risk_allowed" }],
    ["require_approval", { decision: "require_approval", reason: "medium_risk_needs_approval" }],
    ["deny", { decision: "deny", reason: "medium_risk_denied" }],
  ])("%s", (mediumRisk, expected) => {
    expect(decide(tool({ risk: "medium" }), { config: config({ mediumRisk }) })).toEqual(expected);
  });

  it("does not change low or high risk", () => {
    expect(decide(tool({ risk: "low" }), { config: config({ mediumRisk: "deny" }) })).toEqual(
      ALLOW_LOW,
    );
    expect(decide(tool({ risk: "high" }), { config: config({ mediumRisk: "allow" }) })).toEqual({
      decision: "deny",
      reason: "high_risk_blocked",
    });
  });
});

describe("high risk switch", () => {
  it("blocks by default", () => {
    expect(decide(tool({ risk: "high" }))).toEqual({
      decision: "deny",
      reason: "high_risk_blocked",
    });
  });

  it("requires approval when enabled, and never allows", () => {
    expect(decide(tool({ risk: "high" }), { config: config({ highRiskEnabled: true }) })).toEqual({
      decision: "require_approval",
      reason: "high_risk_needs_approval",
    });
  });

  it("cannot be loosened by an allow override", () => {
    const loose = config({ highRiskEnabled: true, tools: { "test.tool": "allow" } });

    expect(decide(tool({ risk: "high" }), { config: loose })).toEqual({
      decision: "require_approval",
      reason: "high_risk_needs_approval",
    });
    expect(
      decide(tool({ risk: "high" }), { config: config({ tools: { "test.tool": "allow" } }) }),
    ).toEqual({ decision: "deny", reason: "high_risk_blocked" });
  });
});

describe("per-tool overrides", () => {
  it.each([
    ["allow", "medium", { decision: "allow", reason: "override_allowed" }],
    [
      "require_approval",
      "low",
      { decision: "require_approval", reason: "override_needs_approval" },
    ],
    ["deny", "low", { decision: "deny", reason: "override_denied" }],
    ["deny", "medium", { decision: "deny", reason: "override_denied" }],
  ])("%s on a %s-risk tool", (decision, risk, expected) => {
    expect(
      decide(tool({ risk: risk as RiskLevel }), {
        config: config({ tools: { "test.tool": decision } }),
      }),
    ).toEqual(expected);
  });

  it("applies to the named tool only", () => {
    const cfg = config({ tools: { "other.tool": "deny" } });

    expect(decide(tool(), { config: cfg })).toEqual(ALLOW_LOW);
  });

  it("does not find an inherited member for a tool called constructor", () => {
    expect(decide(tool({ id: "constructor" }))).toEqual(ALLOW_LOW);
    expect(decide(tool({ id: "toString", risk: "medium" }))).toEqual({
      decision: "require_approval",
      reason: "medium_risk_needs_approval",
    });
  });

  it("an allow override loosens medium risk but a permission rule still tightens it", () => {
    const cfg = config({
      tools: { "test.tool": "allow" },
      permissions: { "memory.write": "require_approval" },
    });

    expect(
      decide(tool({ risk: "medium", permissions: ["memory.write"] }), { config: cfg }),
    ).toEqual({
      decision: "require_approval",
      reason: "permission_needs_approval",
    });
  });
});

describe("per-permission rules", () => {
  it("require_approval applies to a low-risk tool that holds the permission", () => {
    expect(
      decide(tool({ permissions: ["email.read"] }), {
        config: config({ permissions: { "email.read": "require_approval" } }),
      }),
    ).toEqual({ decision: "require_approval", reason: "permission_needs_approval" });
  });

  it("deny applies and beats an allow override", () => {
    expect(
      decide(tool({ permissions: ["email.read"] }), {
        config: config({
          permissions: { "email.read": "deny" },
          tools: { "test.tool": "allow" },
        }),
      }),
    ).toEqual({ decision: "deny", reason: "permission_denied" });
  });

  it("does not touch a tool without that permission", () => {
    expect(
      decide(tool({ permissions: ["memory.read"] }), {
        config: config({ permissions: { "email.read": "deny" } }),
      }),
    ).toEqual(ALLOW_LOW);
  });
});

describe("deny beats require_approval beats allow", () => {
  const ORDER = { allow: 0, require_approval: 1, deny: 2 } as const;
  const configs: Record<string, unknown>[] = [
    {},
    { mediumRisk: "allow" },
    { mediumRisk: "deny" },
    { highRiskEnabled: true },
    { tools: { "test.tool": "allow" } },
    { tools: { "test.tool": "require_approval" } },
    { tools: { "test.tool": "deny" } },
    { permissions: { "files.write": "require_approval" } },
    { permissions: { "files.write": "deny" } },
  ];

  it.each(configs.flatMap((partial) => RISK_LEVELS.map((risk) => ({ partial, risk }))))(
    "is never looser than the risk default for $risk with $partial",
    ({ partial, risk }) => {
      const facts = tool({ risk, permissions: ["files.write"] });
      const outcome = decide(facts, { config: config(partial) });
      const base = decide(facts);

      // Only an explicit medium-risk setting or a tool override on a medium tool may loosen, and
      // switching high risk on moves it from blocked to approval (still never to allow).
      const mayLoosen =
        (risk === "medium" && ("mediumRisk" in partial || "tools" in partial)) ||
        (risk === "high" && "highRiskEnabled" in partial);
      if (!mayLoosen) expect(ORDER[outcome.decision]).toBeGreaterThanOrEqual(ORDER[base.decision]);
      if (risk === "high") expect(outcome.decision).not.toBe("allow");
      expect(isPolicyDecisionKind(outcome.decision)).toBe(true);
      expect(isPolicyReasonCode(outcome.reason)).toBe(true);
    },
  );
});

describe("folder rules", () => {
  const rule: FolderRule = {
    toolId: "test.tool",
    argument: "folder",
    allowedFolders: ["Anton/Inbox", "Anton/Ideas"],
  };
  const writer = tool({ risk: "medium", permissions: ["files.write"] });
  const allowAll = config({ tools: { "test.tool": "allow" } });
  function folderDecision(folder: unknown, options: { config?: PolicyConfig } = {}): PolicyOutcome {
    return decide(writer, {
      config: options.config ?? allowAll,
      folderRules: [rule],
      input: { folder, title: "x" },
    });
  }

  it.each(["Anton/Inbox", "Anton/Inbox/", "Anton/Inbox/Sub", "Anton/Ideas", "./Anton//Inbox"])(
    "lets %j through to the later rules",
    (folder) => {
      expect(folderDecision(folder)).toEqual({ decision: "allow", reason: "override_allowed" });
    },
  );

  it("still asks for approval by default inside an allowed folder", () => {
    expect(folderDecision("Anton/Inbox", { config: DEFAULT_POLICY_CONFIG })).toEqual({
      decision: "require_approval",
      reason: "medium_risk_needs_approval",
    });
  });

  it.each([
    "Notes",
    "Anton",
    "Anton/Other",
    "Anton/InboxX",
    "Anton/Inbox/../Other",
    "Anton/../Notes",
    "../Anton/Inbox",
    "/Anton/Inbox",
    "C:/Anton/Inbox",
    "Anton\\Inbox",
    "Anton/%2e%2e/Notes",
    "Anton%2FInbox",
    "%2e%2e/Anton/Inbox",
    "anton/inbox",
    "ANTON/INBOX",
    "Anton/inbox",
    "Anton/Inbox\u200b",
    "Anton/\u202eInbox",
    "Anton/Inbox\0",
    "Anton/Cafe\u0301",
  ])("denies the folder %j", (folder) => {
    const outcome = folderDecision(folder);

    expect(outcome.decision).toBe("deny");
    expect(["folder_not_allowed", "folder_argument_invalid"]).toContain(outcome.reason);
  });

  it.each([
    ["a missing argument", undefined],
    ["a number", 5],
    ["null", null],
    ["an array", ["Anton/Inbox"]],
    ["an object", { path: "Anton/Inbox" }],
    ["an empty string", ""],
    ["a lone dot", "."],
  ])("denies %s as an invalid folder argument", (_name, folder) => {
    expect(folderDecision(folder)).toEqual({ decision: "deny", reason: "folder_argument_invalid" });
  });

  it("denies a non-object input", () => {
    for (const input of [null, "Anton/Inbox", 3, undefined]) {
      expect(decide(writer, { config: allowAll, folderRules: [rule], input })).toEqual({
        decision: "deny",
        reason: "folder_argument_invalid",
      });
    }
  });

  it("beats an allow override and an allow medium-risk setting", () => {
    const wide = config({ mediumRisk: "allow", tools: { "test.tool": "allow" } });

    expect(folderDecision("Notes", { config: wide })).toEqual({
      decision: "deny",
      reason: "folder_not_allowed",
    });
  });

  it("denies every call when the rule declares no folders", () => {
    expect(
      decide(writer, {
        config: allowAll,
        folderRules: [{ ...rule, allowedFolders: [] }],
        input: { folder: "Anton/Inbox" },
      }),
    ).toEqual({ decision: "deny", reason: "folder_not_allowed" });
  });

  it("ignores a declared folder that is not a valid path", () => {
    const outcome = decide(writer, {
      config: allowAll,
      folderRules: [{ ...rule, allowedFolders: ["../Anton", "", "Anton/Inbox"] }],
      input: { folder: "Notes" },
    });

    expect(outcome.reason).toBe("folder_not_allowed");
  });

  it("does not restrict a tool without a declared rule", () => {
    expect(
      decide(tool({ id: "other.tool" }), { folderRules: [rule], input: { folder: "Notes" } }),
    ).toEqual(ALLOW_LOW);
  });

  it("reads only the declared argument name, never another", () => {
    expect(
      decide(writer, {
        config: allowAll,
        folderRules: [rule],
        input: { path: "Anton/Inbox", directory: "Anton/Inbox" },
      }),
    ).toEqual({ decision: "deny", reason: "folder_argument_invalid" });
  });

  it("lets the user's file narrow the folders but never widen them", () => {
    const narrowed = config({
      tools: { "test.tool": "allow" },
      folders: { "test.tool": ["Anton/Inbox"] },
    });
    const widened = config({
      tools: { "test.tool": "allow" },
      folders: { "test.tool": ["Anton", "Notes"] },
    });

    expect(folderDecision("Anton/Ideas", { config: narrowed }).reason).toBe("folder_not_allowed");
    expect(folderDecision("Anton/Inbox", { config: narrowed }).decision).toBe("allow");
    expect(folderDecision("Notes", { config: widened }).reason).toBe("folder_not_allowed");
    expect(folderDecision("Anton/Inbox", { config: widened }).decision).toBe("allow");
  });

  describe("narrowing by the user's file", () => {
    function narrowed(declared: string[], limits: string[], folder: string): PolicyOutcome {
      return decide(writer, {
        config: config({ tools: { "test.tool": "allow" }, folders: { "test.tool": limits } }),
        folderRules: [{ ...rule, allowedFolders: declared }],
        input: { folder },
      });
    }

    it("a limit below a declared parent narrows to the limit", () => {
      expect(narrowed(["Anton"], ["Anton/Inbox"], "Anton/Inbox").decision).toBe("allow");
      expect(narrowed(["Anton"], ["Anton/Inbox"], "Anton/Inbox/Sub").decision).toBe("allow");
      expect(narrowed(["Anton"], ["Anton/Inbox"], "Anton/Other").reason).toBe("folder_not_allowed");
      expect(narrowed(["Anton"], ["Anton/Inbox"], "Anton").reason).toBe("folder_not_allowed");
    });

    it("a limit above a declared child keeps the declared child", () => {
      expect(narrowed(["Anton/Inbox"], ["Anton"], "Anton/Inbox").decision).toBe("allow");
      expect(narrowed(["Anton/Inbox"], ["Anton"], "Anton/Other").reason).toBe("folder_not_allowed");
    });

    it("an unrelated limit denies everything", () => {
      for (const folder of ["Anton/Inbox", "Notes", "Anton"]) {
        expect(narrowed(["Anton/Inbox"], ["Anton/Ideas"], folder).reason).toBe(
          "folder_not_allowed",
        );
      }
    });

    it("never widens: a limit outside the declared folders adds nothing", () => {
      expect(narrowed(["Anton/Inbox"], ["Anton/Inbox", "Notes"], "Notes").reason).toBe(
        "folder_not_allowed",
      );
      expect(narrowed(["Anton/Inbox"], ["Anton/Inbox", "Notes"], "Anton/Inbox").decision).toBe(
        "allow",
      );
    });

    it("with several declared folders keeps only those that overlap the limits", () => {
      const declared = ["Anton/Inbox", "Anton/Ideas"];

      expect(narrowed(declared, ["Anton/Ideas"], "Anton/Ideas").decision).toBe("allow");
      expect(narrowed(declared, ["Anton/Ideas"], "Anton/Inbox").reason).toBe("folder_not_allowed");
    });
  });

  it("does not let a hostile getter on the input escape", () => {
    const input = {
      get folder(): string {
        throw new Error("boom");
      },
    };

    expect(decide(writer, { config: allowAll, folderRules: [rule], input })).toEqual({
      decision: "deny",
      reason: "policy_error",
    });
  });
});

describe("fail closed", () => {
  const throwing: PolicyRule = () => {
    throw new Error("SECRET rule failure");
  };

  it("denies when a rule throws, with a fixed reason", () => {
    const engine = createPolicyEngine({ config: DEFAULT_POLICY_CONFIG, rules: [throwing] });

    expect(engine.evaluate({ tool: tool(), input: {} })).toEqual({
      decision: "deny",
      reason: "policy_error",
    });
  });

  it("denies when a rule throws after an earlier rule passed", () => {
    const engine = createPolicyEngine({
      config: DEFAULT_POLICY_CONFIG,
      rules: [() => undefined, throwing, () => ({ decision: "allow", reason: "low_risk_allowed" })],
    });

    expect(engine.evaluate({ tool: tool(), input: {} }).decision).toBe("deny");
  });

  it("denies when no rule decides", () => {
    const engine = createPolicyEngine({ config: DEFAULT_POLICY_CONFIG, rules: [] });

    expect(engine.evaluate({ tool: tool(), input: {} })).toEqual({
      decision: "deny",
      reason: "policy_error",
    });
  });

  it("denies an unknown risk level", () => {
    expect(decide(tool({ risk: "extreme" as unknown as RiskLevel }))).toEqual({
      decision: "deny",
      reason: "policy_error",
    });
  });

  it("denies a tool whose facts are malformed", () => {
    const engine = createPolicyEngine({ config: DEFAULT_POLICY_CONFIG });
    for (const bad of [null, undefined, {}, { id: "x" }, { id: "x", risk: "low" }]) {
      const outcome = engine.evaluate({ tool: bad as unknown as PolicyToolFacts, input: {} });
      expect(outcome.decision).toBe("deny");
    }
  });

  it("denies when the permission list is not an array", () => {
    expect(
      decide(tool({ permissions: "memory.read" as unknown as readonly Permission[] })).decision,
    ).toBe("deny");
  });

  it("denies when the tool's getters throw", () => {
    const hostile = {
      id: "test.tool",
      risk: "low",
      enabled: true,
      get permissions(): never {
        throw new Error("boom");
      },
    } as unknown as PolicyToolFacts;

    expect(decide(hostile)).toEqual({ decision: "deny", reason: "policy_error" });
  });

  it("never returns a decision or reason outside the closed lists", () => {
    const risks: unknown[] = ["low", "medium", "high", "x", undefined, null, 1];
    const enabled: unknown[] = [true, false, "yes", undefined];
    for (const risk of risks) {
      for (const flag of enabled) {
        const outcome = decide({ id: "t.t", risk, permissions: [], enabled: flag } as never);
        expect(POLICY_DECISIONS).toContain(outcome.decision);
        expect(POLICY_REASON_CODES).toContain(outcome.reason);
      }
    }
  });

  it("is a pure function: the same query always gives the same answer", () => {
    const engine = createPolicyEngine({ config: DEFAULT_POLICY_CONFIG });
    const query = { tool: tool({ risk: "medium" }), input: {} };

    expect(engine.evaluate(query)).toEqual(engine.evaluate(query));
  });

  it("is not changed by a mutation of the caller's config after construction", () => {
    const mutable = { ...config(), tools: {} as Record<string, string> } as unknown as {
      mediumRisk: string;
      tools: Record<string, string>;
    } & PolicyConfig;
    const engine = createPolicyEngine({ config: mutable });

    // Mutate first, then evaluate: the engine must hold its own copy.
    mutable.mediumRisk = "allow";
    mutable.tools["test.tool"] = "allow";
    const after = engine.evaluate({ tool: tool({ risk: "medium" }), input: {} });

    expect(after).toEqual({ decision: "require_approval", reason: "medium_risk_needs_approval" });
  });

  it("cannot be loosened through the shared default config", () => {
    const shared = DEFAULT_POLICY_CONFIG as unknown as { tools: Record<string, string> };

    expect(Object.isFrozen(DEFAULT_POLICY_CONFIG)).toBe(true);
    expect(Object.isFrozen(DEFAULT_POLICY_CONFIG.tools)).toBe(true);
    expect(Object.isFrozen(DEFAULT_POLICY_CONFIG.permissions)).toBe(true);
    expect(Object.isFrozen(DEFAULT_POLICY_CONFIG.folders)).toBe(true);
    expect(() => {
      shared.tools["test.tool"] = "allow";
    }).toThrow(TypeError);
    expect(decide(tool({ risk: "medium" }))).toEqual({
      decision: "require_approval",
      reason: "medium_risk_needs_approval",
    });
  });

  it("deep-freezes a parsed file, nested objects and arrays included", () => {
    const parsed = config({
      tools: { "a.b": "deny" },
      folders: { "a.b": ["Anton/Inbox"] },
      permissions: { "files.write": "deny" },
    });

    expect(Object.isFrozen(parsed.tools)).toBe(true);
    expect(Object.isFrozen(parsed.permissions)).toBe(true);
    expect(Object.isFrozen(parsed.folders["a.b"])).toBe(true);
    expect(() => {
      (parsed.folders["a.b"] as string[]).push("Notes");
    }).toThrow(TypeError);
  });
});

describe("facts are validated first", () => {
  const loosest = config({ mediumRisk: "allow", tools: { "test.tool": "allow" } });

  it.each([
    ["an unknown risk", { risk: "extreme" }],
    ["a missing risk", { risk: undefined }],
    ["a numeric risk", { risk: 1 }],
    ["a truthy non-boolean enabled", { enabled: "yes" }],
    ["a missing enabled", { enabled: undefined }],
    ["an unknown permission", { permissions: ["files.delete"] }],
    ["a non-string id", { id: 7 }],
  ])("denies %s even with a file that allows everything", (_name, bad) => {
    const facts = { ...tool(), ...bad } as unknown as PolicyToolFacts;

    expect(decide(facts, { config: loosest })).toEqual({
      decision: "deny",
      reason: "policy_error",
    });
  });
});

describe("rule order", () => {
  it("lists every denying rule before every approval rule, and those before every allow", () => {
    const probes: { name: string; outcome: PolicyOutcome }[] = DEFAULT_POLICY_RULES.map(
      (rule, index) => ({ name: String(index), outcome: probe(rule) }),
    ).filter(
      (entry): entry is { name: string; outcome: PolicyOutcome } => entry.outcome !== undefined,
    );
    const rank = { deny: 0, require_approval: 1, allow: 2 } as const;
    const ranks = probes.map((entry) => rank[entry.outcome.decision]);

    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
  });
});

/** The decision a rule yields for the one input built to trigger it, to read the order from. */
function probe(rule: PolicyRule): PolicyOutcome | undefined {
  const everything = config({
    mediumRisk: "allow",
    highRiskEnabled: false,
    permissions: { "memory.write": "require_approval", "files.write": "deny" },
    tools: { "test.tool": "allow" },
  });
  const candidates: PolicyToolFacts[] = [
    tool({ permissions: ["system.execute"] }),
    tool({ enabled: false }),
    tool({ risk: "high" }),
    tool({ permissions: ["files.write"] }),
    tool({ permissions: ["memory.write"] }),
    tool({ risk: "low" }),
  ];
  for (const facts of candidates) {
    const outcome = rule({
      tool: facts,
      input: {},
      config: everything,
      folders: new Map(),
    });
    if (outcome !== undefined) return outcome;
  }
  return undefined;
}
