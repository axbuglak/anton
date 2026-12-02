// Pure helpers that interpret what the gateway answered. No I/O, so each one is unit tested.

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_LISTED_MODELS = 15;
const MAX_NOTE_LENGTH = 120;

/**
 * Refuses to send a key over plain HTTP, except to the local machine (tests, mock servers), and
 * refuses a URL that carries userinfo, a query or a fragment: those can hold credentials, and the
 * probe prints and stores the URL. Every message is fixed and never quotes the value.
 */
export function assertSafeBaseUrl(value) {
  const url = URL.parse(value);
  if (url === null) {
    throw new Error("The gateway base URL is not a valid URL.");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new Error(
      "The gateway base URL must not contain credentials, a query or a fragment. Pass the key through IBM_GATEWAY_API_KEY.",
    );
  }
  if (url.protocol !== "https:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error("Refusing to send the key over plain HTTP. Use an https base URL.");
  }
  return url;
}

/** Joins a path onto the base URL and keeps any path prefix the base already has. */
export function joinUrl(base, path) {
  const root = new URL(base.href.endsWith("/") ? base.href : `${base.href}/`);
  return new URL(path.replace(/^\//, ""), root).href;
}

export function isSuccess(response) {
  return response.status !== undefined && response.status >= 200 && response.status < 300;
}

/** What a status code tells us about the path, in words for the summary table. */
export function classifyStatus(status) {
  if (status === undefined) return "no response";
  if (status >= 200 && status < 300) return "answers";
  if (status >= 300 && status < 400) return "redirect";
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "no such path";
  if (status === 405) return "path exists, method not allowed";
  if (status === 400 || status === 422) return "path exists, request rejected";
  if (status === 429) return "rate limited";
  if (status >= 500) return "server error";
  return "other";
}

export function parseJson(text) {
  if (text === undefined || text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Reads model IDs from the shapes a models endpoint commonly uses. */
export function extractModelIds(json) {
  const list = Array.isArray(json) ? json : (json?.data ?? json?.models);
  if (!Array.isArray(list)) return [];
  return list
    .map((entry) => (typeof entry === "string" ? entry : (entry?.id ?? entry?.name)))
    .filter((id) => typeof id === "string");
}

/** Takes the gateway's own Sonnet entry. Never invents an ID. */
export function pickSonnetModel(modelIds) {
  return modelIds.find((id) => /sonnet/i.test(id));
}

export function summarizeSse(text) {
  const eventNames = new Set();
  let dataLines = 0;
  let doneSentinel = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("event:")) {
      eventNames.add(line.slice("event:".length).trim());
    } else if (line.startsWith("data:")) {
      dataLines += 1;
      doneSentinel ||= line.slice("data:".length).trim() === "[DONE]";
    }
  }
  return {
    isSse: dataLines > 0,
    dataLines,
    eventNames: [...eventNames],
    doneSentinel,
    mentionsUsage: /"usage"\s*:/.test(text),
  };
}

export function describeSse(summary) {
  if (!summary.isSse) return "not server-sent events";
  const events = summary.eventNames.length > 0 ? `, events: ${summary.eventNames.join(", ")}` : "";
  const sentinel = summary.doneSentinel ? ", ends with [DONE]" : "";
  const usage = summary.mentionsUsage ? ", usage present" : ", no usage seen";
  return `server-sent events, ${summary.dataLines} data lines${events}${sentinel}${usage}`;
}

export function truncate(text, limit = MAX_NOTE_LENGTH) {
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length > limit ? `${singleLine.slice(0, limit)}...` : singleLine;
}

export function listModels(modelIds) {
  const shown = modelIds.slice(0, MAX_LISTED_MODELS).join(", ");
  const hidden = modelIds.length - MAX_LISTED_MODELS;
  return hidden > 0 ? `${shown} (and ${hidden} more)` : shown;
}

function tableCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\n/g, " ");
}

/** The report the user reviews and shares. It holds redacted facts, never raw request bodies. */
export function renderSummary({ startedAt, baseUrl, model, stages, findings }) {
  const rows = stages.map((stage) => {
    const timing =
      stage.firstChunkMs === undefined
        ? `${stage.latencyMs ?? "-"} ms`
        : `${stage.latencyMs} ms (first chunk ${stage.firstChunkMs} ms)`;
    const result = stage.error ? `error: ${stage.error}` : (stage.status ?? "-");
    return `| ${stage.sequence} | ${tableCell(stage.name)} | ${stage.method} ${tableCell(stage.path)} | ${tableCell(result)} | ${tableCell(stage.verdict)} | ${tableCell(stage.contentType ?? "-")} | ${timing} | ${tableCell(stage.notes.join("; "))} |`;
  });

  return [
    "# Gateway probe summary",
    "",
    `- Started: ${startedAt}`,
    `- Base URL: ${baseUrl}`,
    `- Model used: ${model ?? "none (not found or not given)"}`,
    "",
    "## Findings",
    "",
    ...findings.map((finding) => `- ${finding}`),
    "",
    "## Stages",
    "",
    "| # | Stage | Request | Result | Verdict | Content type | Timing | Notes |",
    "| - | ----- | ------- | ------ | ------- | ------------ | ------ | ----- |",
    ...rows,
    "",
    "Request and response files for each stage sit next to this file, already redacted.",
    "",
  ].join("\n");
}
