import type { MessageRepository } from "@anton/domain";
import type { Logger } from "../logging/logger.js";

/**
 * Fails every message left `streaming` by a previous process, so a crash never
 * leaves a reply that looks live forever (ADR-0013).
 *
 * Call it ONLY at startup, before the server listens. Never call it while runs
 * exist: it would fail their messages. P3-01 replaces it with run-aware reconciliation.
 */
export function recoverInterruptedMessages(messages: MessageRepository, logger: Logger): number {
  const recovered = messages.failInterruptedStreaming();
  logger.info({ recovered }, "Failed interrupted streaming messages");
  return recovered;
}
