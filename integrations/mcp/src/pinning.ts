import { createHash } from "node:crypto";
import { canonicalJson } from "@anton/domain";
import type { JsonValue, McpServerPin, McpSuspiciousCode, McpToolPin } from "@anton/domain";
import type { McpServerConfig } from "./config.js";
import type { McpToolDescriptor } from "./connection.js";
import { cleanInputSchema, cleanUntrustedText } from "./schema-clean.js";
import { detectSuspicious } from "./suspicious.js";

// Longer than what the model sees (400): a change hidden past the visible cap still changes the
// hash, so a server cannot rewrite the invisible tail of a description unnoticed.
const HASHED_DESCRIPTION_CHARS = 2_000;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function canonicalOrFallback(value: unknown): string {
  try {
    return canonicalJson(value as JsonValue);
  } catch {
    // Not plain JSON (it came off the wire, so it should be): a fixed marker still changes the
    // hash when a value turns from valid into invalid.
    return '"unhashable"';
  }
}

/**
 * Hash of what identifies a server: transport, command and arguments (or the URL) and the NAMES of
 * the env variables and headers it is given. Never an env value or a secret: the config only holds
 * names, and values are read from the host at connect time and never reach this function.
 */
export function identityHashOf(config: McpServerConfig): string {
  const identity: JsonValue =
    config.transport === "stdio"
      ? ["stdio", config.command, config.args, config.cwd ?? null, config.env]
      : ["http", config.url, config.headerEnv];
  return sha256(canonicalOrFallback(identity));
}

/** Hash of the name and the cleaned definition: what the model and the validator would see. */
export function definitionHashOf(descriptor: McpToolDescriptor): string {
  const schema = cleanInputSchema(descriptor.inputSchema);
  return sha256(
    canonicalOrFallback([
      descriptor.name,
      cleanUntrustedText(descriptor.description, HASHED_DESCRIPTION_CHARS),
      // An unsupported schema (the tool is not offered anyway) still hashes its raw form.
      schema ?? { raw: descriptor.inputSchema },
    ]),
  );
}

export function toolListHashOf(tools: readonly { name: string; definitionHash: string }[]): string {
  const lines = tools.map((tool) => `${tool.name}:${tool.definitionHash}`).sort();
  return sha256(lines.join("\n"));
}

export interface DiscoveredToolFacts {
  readonly name: string;
  readonly definitionHash: string;
  readonly suspiciousCodes: readonly McpSuspiciousCode[];
}

export function factsOf(descriptor: McpToolDescriptor): DiscoveredToolFacts {
  return {
    name: descriptor.name,
    definitionHash: definitionHashOf(descriptor),
    suspiciousCodes: detectSuspicious(descriptor),
  };
}

export interface PinChanges {
  readonly firstSight: boolean;
  readonly identityChanged: boolean;
  readonly newTools: readonly string[];
  readonly changedTools: readonly string[];
  readonly removedTools: readonly string[];
  readonly flaggedTools: readonly string[];
  /** The stored pin already says exactly this: nothing to write. */
  readonly unchanged: boolean;
}

export interface PinEvaluation {
  readonly pin: McpServerPin;
  /** Names that may be offered: status `approved` and not flagged without a user decision. */
  readonly approvedNames: ReadonlySet<string>;
  readonly changes: PinChanges;
}

export interface EvaluateInput {
  readonly serverId: string;
  readonly previous: McpServerPin | undefined;
  readonly identityHash: string;
  /** Unique names only (the caller drops duplicates). */
  readonly tools: readonly DiscoveredToolFacts[];
  readonly autoPin: boolean;
  readonly now: string;
}

/**
 * The pin policy as a pure function (ADR-0046). Safest default: nothing is approved by the
 * server's own say-so.
 *
 * - First sight: every tool needs review, unless the config says `autoPin: true` (an explicit
 *   user decision). A flagged tool needs review even then.
 * - Identity changed (command, arguments, URL, env or header names): everything needs review
 *   again, `autoPin` or not, because it may be a different program.
 * - Same identity: a tool whose definition hash is unchanged keeps its status; a new or changed
 *   tool needs review (a rejected tool that changed gets another review); a removed tool is
 *   dropped from the pin. A tool the user approved keeps that decision even if a newer detector
 *   flags it: the user saw that exact definition.
 */
export function evaluatePin(input: EvaluateInput): PinEvaluation {
  const { previous, identityHash, tools } = input;
  const firstSight = previous === undefined;
  const identityChanged = previous !== undefined && previous.identityHash !== identityHash;
  const before = new Map((previous?.tools ?? []).map((tool) => [tool.name, tool]));

  const newTools: string[] = [];
  const changedTools: string[] = [];
  const flaggedTools: string[] = [];
  const pinned: McpToolPin[] = tools.map((tool) => {
    const prior = before.get(tool.name);
    const flagged = tool.suspiciousCodes.length > 0;
    if (flagged) flaggedTools.push(tool.name);
    let status: McpToolPin["status"] = "needs_review";
    if (firstSight) {
      if (input.autoPin && !flagged) status = "approved";
    } else if (!identityChanged) {
      if (prior === undefined) newTools.push(tool.name);
      else if (prior.definitionHash !== tool.definitionHash) changedTools.push(tool.name);
      else status = prior.status;
    }
    return {
      name: tool.name,
      definitionHash: tool.definitionHash,
      status,
      suspiciousCodes: tool.suspiciousCodes,
    };
  });
  const present = new Set(tools.map((tool) => tool.name));
  const removedTools = [...before.keys()].filter((name) => !present.has(name));
  pinned.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const toolListHash = toolListHashOf(tools);
  const unchanged =
    previous !== undefined &&
    previous.identityHash === identityHash &&
    previous.toolListHash === toolListHash &&
    sameTools(previous.tools, pinned);
  const pin: McpServerPin = {
    serverId: input.serverId,
    identityHash,
    toolListHash,
    updatedAt: unchanged ? previous.updatedAt : input.now,
    tools: pinned,
  };
  return {
    pin,
    approvedNames: new Set(pinned.filter((tool) => tool.status === "approved").map((t) => t.name)),
    changes: {
      firstSight,
      identityChanged,
      newTools,
      changedTools,
      removedTools,
      flaggedTools,
      unchanged,
    },
  };
}

function sameTools(left: readonly McpToolPin[], right: readonly McpToolPin[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((tool, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      tool.name === other.name &&
      tool.definitionHash === other.definitionHash &&
      tool.status === other.status &&
      tool.suspiciousCodes.join(",") === other.suspiciousCodes.join(",")
    );
  });
}
