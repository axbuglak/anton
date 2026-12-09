import type { JsonValue } from "../json.js";

/**
 * Golden vectors for the tool-call hash (ADR-0038). Two implementations exist, one in
 * `packages/policy` (`hashToolCall`) and one in `packages/agent-runtime` (`hashArguments`), and
 * `agent-runtime` may not import `policy`. Both packages' tests assert these exact values, so a
 * change to either format fails in both places. Never edit a hash to make a test pass: a change
 * here means every stored approval hash is invalid and needs a new version prefix.
 */
export interface ToolCallHashVector {
  readonly name: string;
  readonly toolId: string;
  readonly input: JsonValue;
  readonly hash: string;
}

export const TOOL_CALL_HASH_VECTORS: readonly ToolCallHashVector[] = [
  {
    name: "empty object",
    toolId: "t",
    input: {},
    hash: "5aa6ced87639c3d76593f5f1700f249181dd2b1424250ec8d2a0b0cb29d0ad5e",
  },
  {
    name: "ascii",
    toolId: "notes.create",
    input: { folder: "Anton/Inbox", body: "hello" },
    hash: "005d4ad142109f57495cccf70fe54f3f5aace466ef9aa22c3e616418a9b302d8",
  },
  {
    name: "non-ascii",
    toolId: "notes.create",
    input: { t: "Grüße, Привіт, 日本語, 😀", k: "é" },
    hash: "be4d2f9a653ddec84567493ee9801d607524c42ec51be95e9af3b7a981b1b072",
  },
  {
    name: "nested arrays and mixed keys",
    toolId: "a.b",
    input: { z: [1, [2, { y: [], x: {} }], "s"], a: null, b: true },
    hash: "75430d4bcf946f18f3b483846e51892f1eb71548e67480d7db91c4fb9bcf9b70",
  },
  {
    name: "numbers",
    toolId: "a.b",
    input: { n: [0, -0, 1, 1.5, 1e21, 1e-7, -3, 123456789012] },
    hash: "64d12f1ff8122a39beaea5acf61d2a1c3adcef9be8251122241f2d6b0ff79117",
  },
  {
    name: "escapes",
    toolId: "a.b",
    input: { s: 'q"\\\n\t <>&' },
    hash: "47c1455ae5b52ce541db6bb4ead1cca0faeec9c1a0bd2a7b0524656b429dbab0",
  },
];
