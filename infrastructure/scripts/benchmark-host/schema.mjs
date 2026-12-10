// Result file shape of the host benchmark (P10-05). A small hand validator: scripts under
// infrastructure/ have no access to the workspace's Zod.

export const SCHEMA_VERSION = 1;
export const RESULT_KIND = "anton-host-benchmark";

/** Every measurement is either measured, not measured with a reason, or failed with a reason. */
const MEASUREMENT_KEYS = [
  "startup",
  "memory",
  "indexing",
  "search",
  "sqlite",
  "restart",
  "disk",
  "firstToken",
  "optionalWorkloads",
];
const STATUSES = ["measured", "not_measured", "failed"];
const SUMMARY_KEYS = ["count", "min", "mean", "p50", "p95", "max"];
const HOST_KEYS = [
  "platform",
  "osRelease",
  "arch",
  "cpuModel",
  "cpuCount",
  "totalMemoryMb",
  "nodeVersion",
];
export const OPTIONAL_WORKLOADS = ["localEmbeddings", "localStt", "ocr"];

export const HOST_TEXT_PATTERN = /^[\w .\-()]{1,64}$/;

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

function checkSummary(summary, path, errors) {
  if (!isObject(summary)) return errors.push(`${path} must be a summary object`);
  for (const key of SUMMARY_KEYS) {
    if (!isNumber(summary[key])) errors.push(`${path}.${key} must be a number`);
  }
}

/** Fields that must be numbers or summaries when a measurement is `measured`. */
const MEASURED_SHAPE = {
  startup: { numbers: ["readyMs"] },
  memory: { numbers: ["idleRssMb", "peakRssMb", "burstRequests"] },
  indexing: { numbers: ["notes", "chunks", "firstIndexMs", "unchangedIndexMs"] },
  search: { numbers: ["queries"], summaries: ["latencyMs"] },
  sqlite: { summaries: ["writeMs", "readMs"] },
  restart: { numbers: ["readyMs"] },
  disk: {
    numbers: ["conversations", "bytesPerConversation", "perDayMb", "perYearMb"],
  },
};

/**
 * @param {unknown} value parsed JSON
 * @returns {{ok: true} | {ok: false, errors: string[]}}
 */
export function validateResult(value) {
  const errors = [];
  if (!isObject(value)) return { ok: false, errors: ["result must be an object"] };
  if (value.kind !== RESULT_KIND) errors.push(`kind must be ${RESULT_KIND}`);
  if (value.schemaVersion !== SCHEMA_VERSION)
    errors.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  if (typeof value.generatedAt !== "string" || Number.isNaN(Date.parse(value.generatedAt))) {
    errors.push("generatedAt must be an ISO date string");
  }
  if (typeof value.smokeRun !== "boolean") errors.push("smokeRun must be a boolean");
  if (!isObject(value.host)) {
    errors.push("host must be an object");
  } else {
    for (const key of HOST_KEYS) {
      if (value.host[key] === undefined || value.host[key] === null || value.host[key] === "") {
        errors.push(`host.${key} is required`);
      } else if (typeof value.host[key] === "string" && !HOST_TEXT_PATTERN.test(value.host[key])) {
        errors.push(`host.${key} has characters that are not allowed`);
      }
    }
  }
  if (!isObject(value.measurements)) {
    errors.push("measurements must be an object");
    return { ok: false, errors };
  }
  for (const key of MEASUREMENT_KEYS) {
    const entry = value.measurements[key];
    if (!isObject(entry)) {
      errors.push(`measurements.${key} is missing`);
      continue;
    }
    if (!STATUSES.includes(entry.status)) {
      errors.push(`measurements.${key}.status must be one of ${STATUSES.join(", ")}`);
      continue;
    }
    if (entry.status !== "measured") {
      if (typeof entry.reason !== "string" || entry.reason === "") {
        errors.push(`measurements.${key}.reason is required when not measured`);
      }
      continue;
    }
    if (key === "firstToken") {
      if (!isNumber(entry.ms)) errors.push("measurements.firstToken.ms must be a number");
      continue;
    }
    if (key === "optionalWorkloads") continue;
    const shape = MEASURED_SHAPE[key];
    for (const name of shape.numbers ?? []) {
      if (!isNumber(entry[name])) errors.push(`measurements.${key}.${name} must be a number`);
    }
    for (const name of shape.summaries ?? []) {
      checkSummary(entry[name], `measurements.${key}.${name}`, errors);
    }
  }
  const optional = value.measurements.optionalWorkloads;
  if (isObject(optional)) {
    for (const name of OPTIONAL_WORKLOADS) {
      if (
        !isObject(optional.workloads?.[name]) ||
        optional.workloads[name].status !== "not_measured"
      ) {
        errors.push(`measurements.optionalWorkloads.workloads.${name} must be not_measured`);
      }
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
