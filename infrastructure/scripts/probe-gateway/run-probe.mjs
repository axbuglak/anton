import {
  classifyStatus,
  describeSse,
  extractModelIds,
  isSuccess,
  joinUrl,
  listModels,
  parseJson,
  pickSonnetModel,
  renderSummary,
  summarizeSse,
  truncate,
} from "./analyze.mjs";
import { createRecorder } from "./recorder.mjs";
import { createRedactor } from "./redact.mjs";
import { solidRedPngBase64 } from "./sample-image.mjs";
import { sendRequest } from "./http.mjs";
import {
  PARALLEL_TOOL_PROMPT,
  STYLES,
  TOOL_PROMPT,
  TOOL_RESULT_TEXT,
  argumentsAsObject,
} from "./styles.mjs";

// Read-only requests that most gateways answer with a model list or an API description.
const DISCOVERY_PATHS = ["", "v1/models", "models", "openapi.json"];
const NONEXISTENT_MODEL = "probe-nonexistent-model";
// Not a secret: a placeholder that no gateway accepts, used to capture the auth error format.
const INVALID_KEY = "invalid-probe-key";

/**
 * Probes the gateway in stages and records every exchange. It finds out what the gateway speaks,
 * and never assumes. Later stages run only for a protocol style whose text request succeeded, so
 * a wrong guess costs one request and not a full test run.
 */
export async function runProbe({
  baseUrl,
  apiKey,
  model: requestedModel,
  timeoutMs,
  outputDirectory,
  send = sendRequest,
  now = () => new Date(),
}) {
  const redactor = createRedactor([apiKey]);
  const recorder = createRecorder({ directory: outputDirectory, redactor });
  const stages = [];
  const findings = [];

  async function runStage({ name, method = "POST", path, headers, body }) {
    const url = joinUrl(baseUrl, path);
    const response = await send({ url, method, headers, body, timeoutMs });
    const stage = {
      sequence: stages.length + 1,
      name,
      method,
      path: path === "" ? "/" : `/${path}`,
      status: response.status,
      error: response.error,
      contentType: response.contentType,
      latencyMs: response.latencyMs,
      firstChunkMs: response.firstChunkMs,
      verdict: response.error ? "failed" : classifyStatus(response.status),
      notes: [],
    };
    stages.push(stage);
    recorder.recordStage({
      sequence: stage.sequence,
      name,
      request: { method, url, headers, body },
      response,
    });
    return { response, stage, json: parseJson(response.text) };
  }

  const authOnly = { authorization: `Bearer ${apiKey}` };

  // Stage 1: what does the gateway offer?
  const discoveredModels = [];
  for (const path of DISCOVERY_PATHS) {
    const { response, stage, json } = await runStage({
      name: `discover ${path || "root"}`,
      method: "GET",
      path,
      headers: authOnly,
    });
    const modelIds = isSuccess(response) ? extractModelIds(json) : [];
    if (modelIds.length > 0) {
      discoveredModels.push(...modelIds);
      stage.notes.push(`${modelIds.length} models: ${listModels(modelIds)}`);
    } else if (isSuccess(response)) {
      stage.notes.push(truncate(redactor.text(response.text)));
    }
  }

  const model = requestedModel || pickSonnetModel(discoveredModels);
  const modelSource = requestedModel ? "given" : "found in the gateway's own model list";
  if (!model) {
    findings.push(
      "No Sonnet model ID found. Set IBM_GATEWAY_MODEL to the ID from the gateway's documentation and run again. The probe never guesses a model ID.",
    );
    return finish();
  }
  findings.push(`Model ID ${model} (${modelSource}).`);

  // Stage 2: which protocol style and path answers a plain text request?
  const workingStyles = [];
  for (const style of STYLES) {
    const headers = style.headers(apiKey);
    for (const path of style.textPaths) {
      const { response, stage, json } = await runStage({
        name: `${style.id} text`,
        path,
        headers,
        body: style.text(model),
      });
      if (!isSuccess(response)) {
        stage.notes.push(truncate(redactor.text(response.text ?? "")));
        continue;
      }
      const parsed = style.parse(json);
      stage.notes.push(
        `text ${JSON.stringify(parsed.text)}`,
        `finish ${parsed.finishReason}`,
        `usage fields: ${parsed.usageKeys.join(", ") || "none"}`,
      );
      workingStyles.push({ style, path, headers });
      findings.push(`${style.label} answers at /${path}.`);
      break;
    }
  }

  if (workingStyles.length === 0) {
    findings.push(
      "Neither protocol style answered a text request. Read the notes on each stage: a 401 or 403 means the path exists and the key was refused, a 404 means the path is wrong, a 400 means the path exists and the body was refused.",
    );
    return finish();
  }

  // Stage 3: everything else, once per working style.
  const image = solidRedPngBase64();
  for (const { style, path, headers } of workingStyles) {
    const run = (name, body, extraHeaders = headers) =>
      runStage({ name: `${style.id} ${name}`, path, headers: extraHeaders, body });

    const stream = await run("stream", style.stream(model));
    if (isSuccess(stream.response)) {
      const sse = summarizeSse(stream.response.text);
      stream.stage.notes.push(describeSse(sse));
      findings.push(`${style.label} streaming: ${describeSse(sse)}.`);
    }

    const tool = await run("tool call", style.tool(model, TOOL_PROMPT));
    const toolParsed = isSuccess(tool.response) ? style.parse(tool.json) : undefined;
    if (toolParsed) {
      tool.stage.notes.push(
        `tool calls: ${toolParsed.toolCalls.map((call) => call.name).join(", ") || "none"}`,
        `finish ${toolParsed.finishReason}`,
      );
    }

    if (toolParsed && toolParsed.toolCalls.length > 0) {
      const turns = [
        toolParsed.assistantTurn,
        ...style.toolResultTurns(toolParsed.toolCalls, TOOL_RESULT_TEXT),
      ];
      const roundTrip = await run("tool result", style.tool(model, TOOL_PROMPT, turns));
      const answered = isSuccess(roundTrip.response);
      const argumentsReadable = toolParsed.toolCalls.every(
        (call) => argumentsAsObject(call) !== undefined,
      );
      roundTrip.stage.notes.push(answered ? "tool result accepted" : "tool result rejected");
      findings.push(
        `${style.label} tool calling: ${answered ? "round trip works" : "tool call returned but the result was rejected"}, arguments ${argumentsReadable ? "parse as JSON" : "do NOT parse as JSON"}.`,
      );
    } else {
      findings.push(`${style.label} tool calling: the model made no tool call.`);
    }

    const parallel = await run("parallel tools", style.tool(model, PARALLEL_TOOL_PROMPT));
    if (isSuccess(parallel.response)) {
      const count = style.parse(parallel.json).toolCalls.length;
      parallel.stage.notes.push(`${count} tool calls in one turn`);
      findings.push(
        `${style.label} parallel tool calls: ${count > 1 ? "yes" : "not seen"} (${count}).`,
      );
    }

    const structured = await run("structured output", style.structured(model));
    if (isSuccess(structured.response)) {
      const parsed = style.parse(structured.json);
      const payload = parsed.toolCalls[0]
        ? argumentsAsObject(parsed.toolCalls[0])
        : parseJson(parsed.text);
      structured.stage.notes.push(
        payload ? "schema-shaped output received" : "no structured payload",
      );
      findings.push(`${style.label} structured output: ${payload ? "works" : "not honored"}.`);
    }

    const picture = await run("image input", style.image(model, image));
    if (isSuccess(picture.response)) {
      const seesRed = /red/i.test(style.parse(picture.json).text);
      picture.stage.notes.push(seesRed ? "answered red (correct)" : "did not answer red");
      findings.push(
        `${style.label} image input: ${seesRed ? "works" : "accepted but not understood"}.`,
      );
    } else {
      findings.push(`${style.label} image input: rejected with ${picture.response.status}.`);
    }

    const badModel = await run("unknown model", style.text(NONEXISTENT_MODEL));
    badModel.stage.notes.push(truncate(redactor.text(badModel.response.text ?? "")));

    const badKey = await run("invalid key", style.text(model), style.headers(INVALID_KEY));
    badKey.stage.notes.push(truncate(redactor.text(badKey.response.text ?? "")));
    findings.push(`${style.label} invalid key: HTTP ${badKey.response.status ?? "no response"}.`);
  }

  return finish();

  function finish() {
    const markdown = renderSummary({
      startedAt: now().toISOString(),
      baseUrl: baseUrl.origin,
      model,
      stages,
      findings,
    });
    recorder.writeSummary(markdown);
    return { markdown, stages, findings, model, directory: recorder.directory };
  }
}
