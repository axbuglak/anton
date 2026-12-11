// Test doubles for the Telegram integration. A separate subpath (`@anton/integration-telegram/testing`)
// so the production entry point exports no test code and the build excludes this folder.
export { createFakeBotApi, textUpdate, callbackUpdate } from "./fake-bot-api.js";
export type { FakeBotApi, FakeSentMessage } from "./fake-bot-api.js";
