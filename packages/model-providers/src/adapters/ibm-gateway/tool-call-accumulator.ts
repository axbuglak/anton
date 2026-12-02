import { MalformedResponseError } from "../../contracts/index.js";
import type { ToolCallCompleteEvent, ToolCallDeltaEvent } from "../../contracts/index.js";
import {
  MAX_TOOL_ARGUMENT_CHARS,
  MAX_TOOL_CALLS_PER_TURN,
  MAX_TOOL_ID_CHARS,
  MAX_TOOL_NAME_WIRE_CHARS,
  MAX_TOTAL_TOOL_ARGUMENT_CHARS,
  buildToolCall,
} from "./tool-arguments.js";
import type { ToolNameTable } from "./tool-name-mapper.js";
import type { StreamToolCallFragment } from "./stream-wire-schema.js";

/*
 * UNOBSERVED: ADR-0007 only has synchronous tool-call samples, so the streamed `delta.tool_calls`
 * shape follows the OpenAI chat-completions convention and has not been seen live. The accumulator
 * therefore tolerates the usual variations: the id repeated on every fragment, an empty or null
 * `arguments` on the first fragment, null fields, and several calls in one chunk. Everything it
 * receives is untrusted model output, so every error message below is fixed text.
 */

export interface ToolCallAccumulator {
  /**
   * Folds the fragments of one chunk in and returns a delta event per non-empty argument piece.
   * A delta's name and arguments are unvalidated display data (partial JSON, a name that may not be
   * offered) and must never feed execution: a call may only be acted on after `done` with the
   * finish reason `tool_calls`, from the validated `tool-call-complete` events.
   */
  add(fragments: readonly StreamToolCallFragment[]): ToolCallDeltaEvent[];
  readonly hasCalls: boolean;
  /** Validates every accumulated call, returns them in index order and starts over empty. */
  complete(): ToolCallCompleteEvent[];
}

interface PendingCall {
  readonly id: string;
  readonly wireName: string;
  readonly argumentChunks: string[];
  argumentLength: number;
}

function isPresent(value: string | null | undefined): value is string {
  return value !== undefined && value !== null && value !== "";
}

export function createToolCallAccumulator(table: ToolNameTable): ToolCallAccumulator {
  // Keyed by the wire `index`, which is how fragments of parallel calls are told apart.
  const callsByIndex = new Map<number, PendingCall>();
  const knownIds = new Set<string>();
  let totalArgumentLength = 0;

  function open(fragment: StreamToolCallFragment): PendingCall {
    const id = fragment.id;
    const wireName = fragment.function?.name;
    if (!isPresent(id) || !isPresent(wireName)) {
      throw new MalformedResponseError("Gateway stream tool call starts without an id or a name");
    }
    if (id.length > MAX_TOOL_ID_CHARS || wireName.length > MAX_TOOL_NAME_WIRE_CHARS) {
      throw new MalformedResponseError("Gateway stream tool call has an oversized id or name");
    }
    if (callsByIndex.size >= MAX_TOOL_CALLS_PER_TURN) {
      throw new MalformedResponseError("Gateway stream has too many tool calls");
    }
    if (knownIds.has(id)) {
      throw new MalformedResponseError("Gateway stream reuses a tool call id on another index");
    }
    knownIds.add(id);
    const call: PendingCall = { id, wireName, argumentChunks: [], argumentLength: 0 };
    callsByIndex.set(fragment.index, call);
    return call;
  }

  function checkRepeatedFields(call: PendingCall, fragment: StreamToolCallFragment): void {
    const { id } = fragment;
    const wireName = fragment.function?.name;
    if ((isPresent(id) && id !== call.id) || (isPresent(wireName) && wireName !== call.wireName)) {
      throw new MalformedResponseError("Gateway stream changes a tool call id or name");
    }
  }

  function appendArguments(call: PendingCall, text: string): void {
    if (call.argumentLength + text.length > MAX_TOOL_ARGUMENT_CHARS) {
      throw new MalformedResponseError("Tool call arguments exceed the size limit");
    }
    if (totalArgumentLength + text.length > MAX_TOTAL_TOOL_ARGUMENT_CHARS) {
      throw new MalformedResponseError("Tool call arguments of this turn exceed the size limit");
    }
    call.argumentChunks.push(text);
    call.argumentLength += text.length;
    totalArgumentLength += text.length;
  }

  function addFragment(fragment: StreamToolCallFragment): ToolCallDeltaEvent[] {
    const existing = callsByIndex.get(fragment.index);
    if (existing !== undefined) {
      checkRepeatedFields(existing, fragment);
    }
    const call = existing ?? open(fragment);

    const text = fragment.function?.arguments;
    if (!isPresent(text)) {
      return [];
    }
    appendArguments(call, text);
    return [
      {
        type: "tool-call-delta",
        toolCallId: call.id,
        name: table.fromWire(call.wireName),
        argumentsDelta: text,
      },
    ];
  }

  return {
    add(fragments) {
      if (fragments.length > 0 && !table.offered) {
        throw new MalformedResponseError("Gateway stream has tool calls that were not requested");
      }
      return fragments.flatMap(addFragment);
    },
    get hasCalls() {
      return callsByIndex.size > 0;
    },
    complete() {
      const inIndexOrder = [...callsByIndex.entries()].sort(([a], [b]) => a - b);
      const events = inIndexOrder.map(([, call]): ToolCallCompleteEvent => ({
        type: "tool-call-complete",
        toolCall: buildToolCall(call.id, call.wireName, call.argumentChunks.join(""), table),
      }));
      callsByIndex.clear();
      knownIds.clear();
      totalArgumentLength = 0;
      return events;
    },
  };
}
