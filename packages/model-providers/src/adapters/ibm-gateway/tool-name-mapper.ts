import type { Message } from "@anton/domain";
import { InvalidRequestError } from "../../contracts/index.js";
import type { ModelRequest } from "../../contracts/index.js";

/** OpenAI-style function names allow letters, digits, `_` and `-`; the internal `.` is encoded. */
export const MAX_TOOL_NAME_LENGTH = 64;
export const INTERNAL_NAME_SEPARATOR = ".";
export const WIRE_NAME_SEPARATOR = "__";
const ALLOWED_TOOL_NAME = /^[A-Za-z0-9._-]+$/;

/**
 * Two-way mapping between internal tool IDs (`obsidian.search`) and the names the gateway sees
 * (`obsidian__search`). Built per request, so decoding never guesses with a string replace.
 */
export interface ToolNameTable {
  toWire(internal: string): string;
  /** A wire name that is not in the table comes back unchanged, for the runtime to reject. */
  fromWire(wire: string): string;
  /** True when this wire name is the encoding of a tool the request offered. */
  isOfferedWireName(wire: string): boolean;
  /** True when the request offered at least one tool. */
  readonly offered: boolean;
}

/** True for a name the adapter would send: allowlisted characters and within the length limit. */
export function isValidWireName(wire: string): boolean {
  return wire.length <= MAX_TOOL_NAME_LENGTH && ALLOWED_TOOL_NAME.test(wire);
}

/**
 * The dot is always encoded, whether or not the gateway accepts it, so that behaviour does not
 * depend on an unverified gateway detail (ADR-0007). Error messages never echo a name, because tool
 * names in assistant history are model output and not trusted input.
 *
 * Offered tools map both ways. Names that only appear in the history map one way (to the wire), so
 * a name the model once emitted can never make a later request unsendable by clashing with, or
 * decoding into, a tool offered now.
 */
export function createToolNameTable(
  request: Pick<ModelRequest, "tools" | "messages">,
): ToolNameTable {
  const offeredNames = (request.tools ?? []).map((tool) => tool.name);
  const wireByOffered = new Map<string, string>();
  const offeredByWire = new Map<string, string>();

  for (const internal of offeredNames) {
    registerOffered(internal, wireByOffered, offeredByWire);
  }
  const wireByHistoryOnly = encodeHistoryOnlyNames(request.messages, wireByOffered);

  return {
    offered: offeredNames.length > 0,
    toWire(internal) {
      const wire = wireByOffered.get(internal) ?? wireByHistoryOnly.get(internal);
      if (wire === undefined) {
        throw new InvalidRequestError("Tool name is not part of this request");
      }
      return wire;
    },
    fromWire: (wire) => offeredByWire.get(wire) ?? wire,
    isOfferedWireName: (wire) => offeredByWire.has(wire),
  };
}

function encodeName(internal: string): string {
  const wire = internal.replaceAll(INTERNAL_NAME_SEPARATOR, WIRE_NAME_SEPARATOR);
  if (!isValidWireName(wire)) {
    throw new InvalidRequestError(
      `Tool name must use only letters, digits, '.', '_' and '-' and be at most ${String(MAX_TOOL_NAME_LENGTH)} characters once encoded`,
    );
  }
  return wire;
}

function registerOffered(
  internal: string,
  wireByOffered: Map<string, string>,
  offeredByWire: Map<string, string>,
): void {
  if (wireByOffered.has(internal)) {
    throw new InvalidRequestError("The same tool is offered more than once");
  }
  const wire = encodeName(internal);
  if (offeredByWire.has(wire)) {
    throw new InvalidRequestError("Two offered tools map to the same wire name");
  }
  wireByOffered.set(internal, wire);
  offeredByWire.set(wire, internal);
}

function encodeHistoryOnlyNames(
  messages: readonly Message[],
  wireByOffered: ReadonlyMap<string, string>,
): Map<string, string> {
  const wireByHistoryOnly = new Map<string, string>();
  for (const internal of namesInHistory(messages)) {
    if (!wireByOffered.has(internal) && !wireByHistoryOnly.has(internal)) {
      // A clash with an offered tool's wire name is deliberately allowed: the name can only be the
      // model's own earlier emission, and the gateway just sees the same wire name again.
      wireByHistoryOnly.set(internal, encodeName(internal));
    }
  }
  return wireByHistoryOnly;
}

function namesInHistory(messages: readonly Message[]): string[] {
  return messages.flatMap((message) =>
    message.role === "assistant" ? message.toolCalls.map((call) => call.name) : [],
  );
}
