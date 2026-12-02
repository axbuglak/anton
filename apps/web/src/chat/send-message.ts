import { ApiError, NetworkError } from "@anton/api-client";
import type { ApiClient } from "@anton/api-client";
import type { ChatError } from "./chat-types.js";
import { describeError } from "./error-messages.js";

export type SendOutcome =
  | { readonly kind: "accepted"; readonly runId: string }
  /** The conversation already has an answer in progress: reload it and attach. */
  | { readonly kind: "busy"; readonly conversationId: string }
  /**
   * The response was lost and the conversation has an active run. It may be this send's, or
   * another tab's: only the reloaded history can tell (does it end with the sent text).
   */
  | { readonly kind: "maybeAccepted"; readonly conversationId: string }
  | { readonly kind: "failed"; readonly error: ChatError }
  | { readonly kind: "aborted" };

export interface SubmitMessageParams {
  readonly api: ApiClient;
  /** Null means the first message: a conversation is created first. */
  readonly conversationId: string | null;
  readonly text: string;
  readonly signal: AbortSignal;
  /** Called as soon as the new conversation exists, before the message is sent. */
  onConversationCreated(id: string): void;
}

/**
 * A lost response is ambiguous: the server may have started the run (ADR-0016). An active run
 * means the send may have worked, and the caller verifies it. Otherwise the original failure is
 * reported.
 */
async function adoptRunAfterLostResponse(
  api: ApiClient,
  conversationId: string,
  signal: AbortSignal,
  original: unknown,
): Promise<SendOutcome> {
  let checkFailed = false;
  try {
    const { activeRunId } = await api.getConversation(conversationId, { signal });
    if (activeRunId !== null) return { kind: "maybeAccepted", conversationId };
  } catch {
    // The original failure is the one worth showing. The failed check proves nothing either
    // way, so "Try again" is withheld (the message may have been accepted) and a reload offered.
    checkFailed = true;
  }
  if (signal.aborted) return { kind: "aborted" };
  const error = describeError(original);
  return {
    kind: "failed",
    error: checkFailed ? { ...error, retryable: false, reloadable: true } : error,
  };
}

async function failureOutcome(
  params: SubmitMessageParams,
  conversationId: string,
  error: unknown,
): Promise<SendOutcome> {
  if (params.signal.aborted) return { kind: "aborted" };
  if (error instanceof ApiError && error.code === "conversation_busy") {
    return { kind: "busy", conversationId };
  }
  if (error instanceof NetworkError) {
    return adoptRunAfterLostResponse(params.api, conversationId, params.signal, error);
  }
  return { kind: "failed", error: describeError(error) };
}

async function createConversationId(params: SubmitMessageParams): Promise<string> {
  const conversation = await params.api.createConversation(undefined, { signal: params.signal });
  // A creation that finishes after the caller left must not be announced: the parent would
  // navigate to a conversation nobody is looking at.
  if (!params.signal.aborted) params.onConversationCreated(conversation.id);
  return conversation.id;
}

// A function call hides the check from control-flow narrowing: the signal can abort at any await.
function wasAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** Sends one message and classifies the result. Never rejects. */
export async function submitMessage(params: SubmitMessageParams): Promise<SendOutcome> {
  let conversationId = params.conversationId;
  try {
    conversationId ??= await createConversationId(params);
  } catch (error) {
    if (params.signal.aborted) return { kind: "aborted" };
    return { kind: "failed", error: describeError(error) };
  }
  if (wasAborted(params.signal)) return { kind: "aborted" };
  try {
    const { runId } = await params.api.sendMessage(conversationId, params.text, {
      signal: params.signal,
    });
    // A response that arrives after the caller left must not start a run nobody watches.
    return wasAborted(params.signal) ? { kind: "aborted" } : { kind: "accepted", runId };
  } catch (error) {
    return failureOutcome(params, conversationId, error);
  }
}
