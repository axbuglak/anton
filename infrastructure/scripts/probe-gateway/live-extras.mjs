import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyStatus, isSuccess, joinUrl, parseJson, truncate } from "./analyze.mjs";
import { sendRequest } from "./http.mjs";
import { sendAndAbortAfterFirstChunk } from "./live-extras-http.mjs";
import { parseSseChunks } from "./live-extras-sse.mjs";
import {
  EXTRAS_SUMMARY_FILE,
  inlineCode,
  renderExtrasSummary,
  stripControlCharacters,
} from "./live-extras-summary.mjs";
import { createRecorder } from "./recorder.mjs";
import { createRedactor } from "./redact.mjs";
import { TEXT_PROMPT } from "./styles.mjs";

// Raw wire samples for the open live checks in ADR-0007, ADR-0009 and ADR-0010. The adapter turns
// surprises into MalformedResponseError and hides the bytes, so these requests keep them.

export const MAX_EXTRAS_REQUESTS = 12;
const EXTRAS_MAX_TOKENS = 200;
// The only path ADR-0007 verified. Extras never rediscover the protocol.
const CHAT_PATH = "v1/chat/completions";
const FILE_PREFIX = "extras-";

const DOTTED_TOOL_NAME = "demo.echo";
// The encoding the adapter uses (ADR-0010): every dot becomes two underscores.
const ENCODED_TOOL_NAME = "demo__echo";

const ECHO_ARGUMENTS = '{"text":"hello"}';
const ECHO_RESULT = '{"echo":"hello"}';
const NESTED_PROMPT =
  "Describe France: its name, its capital with coordinates, and two neighbors. Answer in the required format.";
const ABORT_PROMPT = "Count from 1 to 100 in words, separated by commas.";

const COUNTRY_PROFILE_SCHEMA = {
  type: "object",
  properties: {
    country: { type: "string" },
    capital: {
      type: "object",
      properties: {
        city: { type: "string" },
        coordinates: {
          type: "object",
          properties: { lat: { type: "number" }, lon: { type: "number" } },
          required: ["lat", "lon"],
          additionalProperties: false,
        },
      },
      required: ["city", "coordinates"],
      additionalProperties: false,
    },
    neighbors: { type: "array", items: { type: "string" } },
  },
  required: ["country", "capital", "neighbors"],
  additionalProperties: false,
};

/** Thrown when a check would send more requests than the cap allows. */
export class ExtrasRequestCapError extends Error {
  constructor(maxRequests) {
    super(`The extras request cap of ${maxRequests} was reached`);
    this.name = "ExtrasRequestCapError";
  }
}

/** Thrown when an output file contains the key. Names the file, never the key. */
export class KeyLeakError extends Error {
  constructor(fileName) {
    super(`The API key was found in ${fileName}. Delete the output folder and do not share it.`);
    this.name = "KeyLeakError";
  }
}

function createRequestBudget(maxRequests) {
  let used = 0;
  return {
    get used() {
      return used;
    },
    take() {
      if (used >= maxRequests) {
        throw new ExtrasRequestCapError(maxRequests);
      }
      used += 1;
    },
  };
}

/** Independent of the redactor on purpose: this is the check that the redactor did its job. */
export function assertNoKeyInDirectory(directory, apiKey) {
  const spellings = [
    apiKey,
    encodeURIComponent(apiKey),
    Buffer.from(apiKey).toString("base64"),
    Buffer.from(apiKey).toString("base64url"),
  ];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const content = readFileSync(join(directory, entry.name), "utf8");
    if (spellings.some((spelling) => content.includes(spelling))) {
      throw new KeyLeakError(entry.name);
    }
  }
}

function userTurn(content) {
  return { role: "user", content };
}

function echoToolBody(wireName) {
  return {
    max_tokens: EXTRAS_MAX_TOKENS,
    stream: true,
    messages: [userTurn("Call the echo tool with the text hello. Use the tool.")],
    tools: [
      {
        type: "function",
        function: {
          name: wireName,
          description: "Returns the text it was given.",
          parameters: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
            additionalProperties: false,
          },
        },
      },
    ],
  };
}

function toolHistoryWithoutToolsBody() {
  return {
    max_tokens: EXTRAS_MAX_TOKENS,
    messages: [
      userTurn("Call the echo tool with the text hello."),
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_probe_1",
            type: "function",
            function: { name: ENCODED_TOOL_NAME, arguments: ECHO_ARGUMENTS },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_probe_1", content: ECHO_RESULT },
    ],
  };
}

function nestedStrictSchemaBody() {
  return {
    max_tokens: EXTRAS_MAX_TOKENS,
    messages: [userTurn(NESTED_PROMPT)],
    response_format: {
      type: "json_schema",
      json_schema: { name: "country_profile", strict: true, schema: COUNTRY_PROFILE_SCHEMA },
    },
  };
}

/** The gateway's words are quoted as data on one line and redacted again before they are shown. */
function quoted(redactor, text) {
  return inlineCode(truncate(redactor.text(String(text ?? ""))));
}

function describeRefusal(response, redactor) {
  if (response.error) {
    return { verdict: "no response", line: `no response (${response.error}).` };
  }
  return {
    verdict: "rejected",
    line: `HTTP ${response.status} (${classifyStatus(response.status)}), error body ${quoted(redactor, response.text)}.`,
  };
}

function describeToolCall(call, redactor) {
  const arguments_ = parseJson(call.argumentsText);
  return `wire name ${quoted(redactor, call.name ?? "(none)")}, id ${call.id ? "present" : "absent"}, ${call.fragments} fragments, arguments ${arguments_ === undefined ? "do NOT parse as JSON" : "parse as JSON"}`;
}

async function checkStreamedToolCall({ call, redactor, wireName }) {
  const { response, file } = await call(`stream tool ${wireName}`, echoToolBody(wireName));
  if (!isSuccess(response)) {
    return { ...describeRefusal(response, redactor), files: [file] };
  }
  const sse = parseSseChunks(response.text);
  const contentType = quoted(redactor, response.contentType ?? "none");
  if (isNotAnEventStream(sse, response)) {
    return { verdict: "accepted", line: NOT_AN_EVENT_STREAM_LINE(response), files: [file] };
  }
  const finish = quoted(redactor, sse.finishReasons.join(", ") || "none");
  const ending = sse.doneSentinel ? "[DONE] seen" : "no [DONE]";
  const calls =
    sse.toolCalls.length === 0
      ? "the model made no tool call"
      : `${sse.toolCalls.length} tool call(s): ${sse.toolCalls.map((item) => describeToolCall(item, redactor)).join("; ")}`;
  return {
    verdict: "accepted",
    line: `accepted (HTTP ${response.status}, content-type ${contentType}), ${sse.chunkCount} chunks${describeUnparsable(sse)}, ${calls}, finish reasons: ${finish}, ${ending}.`,
    files: [file],
  };
}

/** A 2xx body with no chunk and no `[DONE]` is an ordinary answer, not a stream. */
function isNotAnEventStream(sse, response) {
  return sse.chunkCount === 0 && !sse.doneSentinel && String(response.text ?? "").trim() !== "";
}

const NOT_AN_EVENT_STREAM_LINE = (response) =>
  `accepted (HTTP ${response.status}) but not an event stream: the body has no data chunk.`;

function describeUnparsable(sse) {
  return sse.unparsableLines > 0 ? ` (${sse.unparsableLines} unparsable data lines)` : "";
}

function describeUsageChunk(chunk, redactor) {
  const place = !chunk.hasChoices
    ? "usage-only chunk with empty choices"
    : chunk.carriesFinishReason
      ? "usage on the finish chunk"
      : "usage on a content chunk";
  return `${place} (fields ${quoted(redactor, chunk.usageKeys.join(", "))})`;
}

async function checkIncludeUsage({ call, redactor }) {
  const body = {
    max_tokens: EXTRAS_MAX_TOKENS,
    stream: true,
    stream_options: { include_usage: true },
    messages: [userTurn(TEXT_PROMPT)],
  };
  const { response, file } = await call("stream include usage", body);
  if (!isSuccess(response)) {
    return { ...describeRefusal(response, redactor), files: [file] };
  }
  const sse = parseSseChunks(response.text);
  if (isNotAnEventStream(sse, response)) {
    return { verdict: "accepted", line: NOT_AN_EVENT_STREAM_LINE(response), files: [file] };
  }
  const { usageChunks, chunkCount, doneSentinel } = sse;
  const usage =
    usageChunks.length === 0
      ? "no usage chunk in the stream"
      : usageChunks.map((chunk) => describeUsageChunk(chunk, redactor)).join("; ");
  return {
    verdict: "accepted",
    line: `accepted (HTTP ${response.status}), ${chunkCount} chunks${describeUnparsable(sse)}, ${usage}, ${doneSentinel ? "[DONE] seen" : "no [DONE]"}.`,
    files: [file],
  };
}

async function checkToolHistoryWithoutTools({ call, redactor }) {
  const { response, json, file } = await call(
    "tool history without tools",
    toolHistoryWithoutToolsBody(),
  );
  if (!isSuccess(response)) {
    return { ...describeRefusal(response, redactor), files: [file] };
  }
  const choice = json?.choices?.[0];
  return {
    verdict: "accepted",
    line: `accepted (HTTP ${response.status}), finish ${quoted(redactor, choice?.finish_reason)}, content ${quoted(redactor, choice?.message?.content)}.`,
    files: [file],
  };
}

function matchesCountryProfile(payload) {
  return (
    typeof payload?.country === "string" &&
    typeof payload.capital?.city === "string" &&
    typeof payload.capital.coordinates?.lat === "number" &&
    typeof payload.capital.coordinates?.lon === "number" &&
    Array.isArray(payload.neighbors)
  );
}

async function checkNestedStrictSchema({ call, redactor }) {
  const { response, json, file } = await call("nested strict schema", nestedStrictSchemaBody());
  if (!isSuccess(response)) {
    return { ...describeRefusal(response, redactor), files: [file] };
  }
  const choice = json?.choices?.[0];
  const content = choice?.message?.content;
  const payload = parseJson(content);
  const shape =
    payload === undefined
      ? "the content is NOT JSON"
      : matchesCountryProfile(payload)
        ? "the content is JSON and matches the nested shape"
        : "the content is JSON but does NOT match the nested shape";
  return {
    verdict: "accepted",
    line: `accepted (HTTP ${response.status}), ${shape}, finish ${quoted(redactor, choice?.finish_reason)}, content ${quoted(redactor, content)}.`,
    files: [file],
  };
}

async function checkAbortAfterFirstChunk({ call, redactor, sendAbortable }) {
  const body = { max_tokens: EXTRAS_MAX_TOKENS, stream: true, messages: [userTurn(ABORT_PROMPT)] };
  const { response, file } = await call("stream aborted", body, sendAbortable);
  if (!isSuccess(response)) {
    return { ...describeRefusal(response, redactor), files: [file] };
  }
  if (!response.aborted) {
    const empty = response.text === "";
    return {
      verdict: "inconclusive",
      line: empty
        ? "the body was empty, so there was nothing to abort."
        : "the whole answer arrived in the first chunk; abort not observable.",
      files: [file],
    };
  }
  return {
    verdict: "aborted",
    line: `the client aborted the connection after the first chunk (first chunk at ${response.firstChunkMs} ms, closed at ${response.latencyMs} ms). Only the first chunk was kept.`,
    files: [file],
  };
}

const CHECKS = [
  {
    title: `Streamed tool call, dotted name ${DOTTED_TOOL_NAME}`,
    run: (context) => checkStreamedToolCall({ ...context, wireName: DOTTED_TOOL_NAME }),
  },
  {
    title: `Streamed tool call, encoded name ${ENCODED_TOOL_NAME}`,
    run: (context) => checkStreamedToolCall({ ...context, wireName: ENCODED_TOOL_NAME }),
  },
  { title: "stream_options include_usage on a text stream", run: checkIncludeUsage },
  { title: "Tool history with no declared tools", run: checkToolHistoryWithoutTools },
  { title: "Strict json_schema with a nested schema", run: checkNestedStrictSchema },
  { title: "Stream aborted by the client after the first chunk", run: checkAbortAfterFirstChunk },
];

function assertValidOptions({ model, maxRequests }) {
  if (!model) {
    throw new TypeError("Extras need a model ID. Pass --model or set IBM_GATEWAY_MODEL.");
  }
  if (!Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > MAX_EXTRAS_REQUESTS) {
    throw new RangeError(`maxRequests must be a whole number from 1 to ${MAX_EXTRAS_REQUESTS}`);
  }
}

/**
 * Sends a few tiny requests and keeps the raw answers (status, safe headers, every SSE data line),
 * redacted, next to the normal probe output. Every response body is untrusted data: it is stored,
 * parsed as JSON and quoted in the summary, and never followed as an instruction.
 */
export async function runExtras({
  baseUrl,
  apiKey,
  model,
  timeoutMs,
  outputDirectory,
  send = sendRequest,
  sendAbortable = sendAndAbortAfterFirstChunk,
  maxRequests = MAX_EXTRAS_REQUESTS,
  now = () => new Date(),
}) {
  assertValidOptions({ model, maxRequests });
  const redactor = createRedactor([apiKey]);
  const recorder = createRecorder({
    directory: outputDirectory,
    redactor,
    filePrefix: FILE_PREFIX,
  });
  const budget = createRequestBudget(maxRequests);
  const url = joinUrl(baseUrl, CHAT_PATH);
  const headers = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
  let sequence = 0;

  async function call(name, body, sender = send) {
    budget.take();
    const request = { method: "POST", url, headers, body: { model, ...body } };
    const response = await sender({ ...request, timeoutMs });
    sequence += 1;
    const file = recorder.recordStage({ sequence, name, request, response });
    return { response, json: parseJson(response.text), file };
  }

  async function runChecksAndWriteSummary() {
    const checks = [];
    for (const check of CHECKS) {
      try {
        const outcome = await check.run({ call, redactor, sendAbortable });
        checks.push({ title: check.title, ...outcome });
      } catch (error) {
        if (!(error instanceof ExtrasRequestCapError)) throw error;
        checks.push({
          title: check.title,
          verdict: "skipped",
          line: `not run, the request cap of ${maxRequests} was reached.`,
          files: [],
        });
      }
    }
    const markdown = stripControlCharacters(
      redactor.text(
        renderExtrasSummary({
          startedAt: now().toISOString(),
          baseUrl: baseUrl.origin,
          model,
          checks,
          requestsUsed: budget.used,
          maxRequests,
        }),
      ),
    );
    recorder.writeText(EXTRAS_SUMMARY_FILE, markdown);
    return { markdown, checks, requestsUsed: budget.used, directory: recorder.directory };
  }

  let result;
  try {
    result = await runChecksAndWriteSummary();
  } catch (failure) {
    // Files may already be on disk when a check fails, so the key scan runs on this path too.
    throwWithLeakCheck(failure, recorder.directory, apiKey);
  }
  assertNoKeyInDirectory(recorder.directory, apiKey);
  return result;
}

/** Rethrows `failure`. A leak found on the way is added, so it never hides the original error. */
function throwWithLeakCheck(failure, directory, apiKey) {
  try {
    assertNoKeyInDirectory(directory, apiKey);
  } catch (leak) {
    throw new AggregateError([failure, leak], `${failure.message} (and: ${leak.message})`, {
      cause: leak,
    });
  }
  throw failure;
}
