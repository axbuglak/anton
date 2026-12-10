// Side by side table of benchmark results (P10-05). Pure: returns text.
import { validateResult } from "./schema.mjs";
import { stripControl } from "./safety.mjs";

/** Rows: label, unit-bearing getter. A missing measurement prints "n/a". */
const ROWS = [
  ["startup to healthy (ms)", (m) => m.startup.readyMs],
  ["restart to healthy (ms)", (m) => m.restart.readyMs],
  ["idle RSS (MB)", (m) => m.memory.idleRssMb],
  ["peak RSS in burst (MB)", (m) => m.memory.peakRssMb],
  ["first index (ms)", (m) => m.indexing.firstIndexMs],
  ["unchanged reindex (ms)", (m) => m.indexing.unchangedIndexMs],
  ["search p50 (ms, in process)", (m) => m.search.latencyMs.p50],
  ["search p95 (ms, in process)", (m) => m.search.latencyMs.p95],
  ["sqlite write p50 (ms)", (m) => m.sqlite.writeMs.p50],
  ["sqlite write p95 (ms)", (m) => m.sqlite.writeMs.p95],
  ["sqlite read p50 (ms)", (m) => m.sqlite.readMs.p50],
  ["sqlite read p95 (ms)", (m) => m.sqlite.readMs.p95],
  ["disk growth (MB/day, assumed)", (m) => m.disk.perDayMb],
  ["first token (ms)", (m) => m.firstToken.ms],
];

function cell(result, getter) {
  try {
    const value = getter(result.measurements);
    return typeof value === "number" ? String(value) : "n/a";
  } catch {
    return "n/a";
  }
}

function columnTitle(result) {
  const { host } = result;
  return stripControl(
    `${host.arch} ${host.cpuCount}c ${Math.round(host.totalMemoryMb / 1024)}GB${result.smokeRun ? " (smoke)" : ""}`,
  );
}

/**
 * @param {readonly {label: string, result: unknown}[]} inputs
 * @returns {string}
 */
export function renderComparison(inputs) {
  const valid = inputs.map(({ label, result }) => {
    const check = validateResult(result);
    if (!check.ok) throw new Error(`${label} is not a valid result: ${check.errors[0]}`);
    return { label, result };
  });
  const header = [
    "metric",
    ...valid.map(({ label, result }) => `${label}: ${columnTitle(result)}`),
  ];
  const body = ROWS.map(([name, getter]) => [
    name,
    ...valid.map(({ result }) => cell(result, getter)),
  ]);
  const table = [header, ...body];
  const widths = header.map((_, column) => Math.max(...table.map((row) => row[column].length)));
  const line = (row) =>
    row
      .map((text, column) => text.padEnd(widths[column]))
      .join("  ")
      .trimEnd();
  const rule = widths.map((width) => "-".repeat(width)).join("  ");
  return [line(header), rule, ...body.map(line)].join("\n");
}
