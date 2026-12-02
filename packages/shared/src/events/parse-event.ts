import type { AntonEvent, AntonEventInput } from "@anton/domain";
import { antonEventInputSchema, antonEventSchema } from "./schemas.js";

export type ParseEventResult =
  | { ok: true; event: AntonEvent }
  | { ok: false; reason: "malformed" | "unknown_type" | "unsupported_version" };

export type ParseEventInputResult =
  { ok: true; input: AntonEventInput } | { ok: false; issues: string[] };

const SUPPORTED_VERSION = 1;
const UNREADABLE_INPUT_ISSUE = "input:unreadable";
const KNOWN_TYPES: ReadonlySet<string> = new Set(
  antonEventSchema.options.map((option) => option.shape.type.value),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A client built for a newer contract must be told apart from garbage, so these two are
// checked before the full parse. Neither check reads further than one field.
function classifyEnvelope(raw: unknown): "unknown_type" | "unsupported_version" | "malformed" {
  if (!isRecord(raw)) return "malformed";
  if (typeof raw["type"] !== "string" || !KNOWN_TYPES.has(raw["type"])) return "unknown_type";
  if ("version" in raw && raw["version"] !== SUPPORTED_VERSION) return "unsupported_version";
  return "malformed";
}

/**
 * Never throws and never repeats the input in its result. The catch covers input with
 * throwing getters, which zod reads while parsing.
 */
export function parseAntonEvent(raw: unknown): ParseEventResult {
  try {
    const parsed = antonEventSchema.safeParse(raw);
    if (parsed.success) return { ok: true, event: parsed.data };
    return { ok: false, reason: classifyEnvelope(raw) };
  } catch {
    return { ok: false, reason: "malformed" };
  }
}

/**
 * Issues are `path:code` strings only. A zod message can quote the rejected value,
 * so it is never used.
 */
export function parseAntonEventInput(raw: unknown): ParseEventInputResult {
  try {
    const parsed = antonEventInputSchema.safeParse(raw);
    if (parsed.success) return { ok: true, input: parsed.data };
    return {
      ok: false,
      issues: parsed.error.issues.map(
        (issue) => `${issue.path.map(String).join(".")}:${issue.code}`,
      ),
    };
  } catch {
    return { ok: false, issues: [UNREADABLE_INPUT_ISSUE] };
  }
}
