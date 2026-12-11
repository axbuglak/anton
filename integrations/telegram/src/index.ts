export { createTelegramIntegration, createTelegramChannel, realSleep } from "./integration.js";
export type { TelegramIntegrationDeps, TelegramIntegrationHandle } from "./integration.js";
export { createBotApi, TelegramApiError, BOT_API_BASE, BOT_API_ERROR_CODES } from "./bot-api.js";
export type { BotApi, BotApiOptions, BotApiErrorCode, InlineKeyboard } from "./bot-api.js";
export {
  decodeApprovalCallback,
  deriveKeys,
  encodeApprovalCallback,
  hashSender,
  verifyApprovalCallback,
} from "./callback-data.js";
export { splitMessage, toPlainText, TELEGRAM_MAX_TEXT_CHARS } from "./text.js";
export {
  MAX_INBOUND_TEXT_CHARS,
  authorize,
  parseUpdate,
  parsedUpdateSchema,
  rawUpdateId,
} from "./updates.js";
export type { ParsedUpdate, OwnerAllowlist } from "./updates.js";
export {
  CALLBACK_TEXTS,
  REPLY_TEXTS,
  TELEGRAM_DELIVER_JOB_TYPE,
  TELEGRAM_INTEGRATION_ID,
  TELEGRAM_MAX_DELIVERY_ATTEMPTS,
  TELEGRAM_TOKEN_PATTERN,
  TELEGRAM_UPDATE_EVENT_TYPE,
  TelegramDeliveryError,
  outboundJobSchema,
  telegramConfigSchema,
} from "./types.js";
export type {
  AnswerResult,
  OutboundJob,
  RunEnd,
  SendResult,
  Sleep,
  TelegramApprovalPort,
  TelegramApprovalView,
  TelegramAudit,
  TelegramChatPort,
  TelegramConfig,
  TelegramEffectGuard,
  TelegramEventSink,
  TelegramLog,
  TelegramOutbox,
  DecisionOutcome,
} from "./types.js";
export type { TelegramService } from "./service.js";
export { MAX_MESSAGE_AGE_SECONDS, POLL_BATCH_LIMIT, POLL_TIMEOUT_SECONDS } from "./poller.js";
