import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderComparison } from "./compare.mjs";
import { SCHEMA_VERSION, validateResult } from "./schema.mjs";
import { percentile, summarize } from "./stats.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const script = resolve(here, "../benchmark-host.mjs");
const built = existsSync(resolve(here, "../../../apps/server/dist/main.js"));

describe("percentile and summarize", () => {
  it("uses nearest rank and returns measured samples", () => {
    const sorted = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(sorted, 0.5)).toBe(5);
    expect(percentile(sorted, 0.95)).toBe(10);
    expect(percentile(sorted, 1)).toBe(10);
    expect(percentile([7], 0.5)).toBe(7);
  });

  it("rejects an empty sample and a bad fraction", () => {
    expect(() => percentile([], 0.5)).toThrow(RangeError);
    expect(() => percentile([1], 0)).toThrow(RangeError);
    expect(() => percentile([1], 1.5)).toThrow(RangeError);
    expect(() => summarize([])).toThrow(RangeError);
  });

  it("summarizes an unsorted sample without mutating it", () => {
    const samples = [5, 1, 3];
    expect(summarize(samples)).toEqual({ count: 3, min: 1, mean: 3, p50: 3, p95: 5, max: 5 });
    expect(samples).toEqual([5, 1, 3]);
  });
});

const summary = { count: 1, min: 1, mean: 1, p50: 1, p95: 1, max: 1 };
function validResult() {
  const skipped = { status: "not_measured", reason: "test" };
  return {
    kind: "anton-host-benchmark",
    schemaVersion: SCHEMA_VERSION,
    generatedAt: "2026-01-01T00:00:00.000Z",
    smokeRun: false,
    host: {
      platform: "linux",
      osRelease: "6.1",
      arch: "arm64",
      cpuModel: "x",
      cpuCount: 4,
      totalMemoryMb: 8192,
      nodeVersion: "v24.0.0",
    },
    measurements: {
      startup: { status: "measured", readyMs: 500 },
      memory: { status: "measured", idleRssMb: 100, peakRssMb: 150, burstRequests: 10 },
      indexing: {
        status: "measured",
        notes: 1,
        chunks: 1,
        firstIndexMs: 1,
        unchangedIndexMs: 1,
      },
      search: { status: "measured", queries: 1, latencyMs: summary },
      sqlite: { status: "measured", writeMs: summary, readMs: summary },
      restart: { status: "measured", readyMs: 400 },
      disk: {
        status: "measured",
        conversations: 1,
        bytesPerConversation: 1,
        perDayMb: 1,
        perYearMb: 365,
      },
      firstToken: skipped,
      optionalWorkloads: {
        status: "not_measured",
        reason: "test",
        workloads: {
          localEmbeddings: skipped,
          localStt: skipped,
          ocr: skipped,
        },
      },
    },
  };
}

describe("validateResult", () => {
  it("accepts a complete result", () => {
    expect(validateResult(validResult())).toEqual({ ok: true });
  });

  it("rejects a wrong version, a missing host field and a reasonless skip", () => {
    const bad = validResult();
    bad.schemaVersion = 99;
    delete bad.host.cpuModel;
    bad.measurements.firstToken = { status: "not_measured" };
    const outcome = validateResult(bad);
    expect(outcome.ok).toBe(false);
    expect(outcome.errors.join("\n")).toMatch(/schemaVersion/);
    expect(outcome.errors.join("\n")).toMatch(/host\.cpuModel/);
    expect(outcome.errors.join("\n")).toMatch(/firstToken\.reason/);
  });

  it("rejects a measured entry with a missing number and non-objects", () => {
    const bad = validResult();
    delete bad.measurements.startup.readyMs;
    expect(validateResult(bad).ok).toBe(false);
    expect(validateResult(null).ok).toBe(false);
  });

  it("requires the optional workloads to stay not measured", () => {
    const bad = validResult();
    bad.measurements.optionalWorkloads.workloads.ocr = { status: "measured" };
    expect(validateResult(bad).ok).toBe(false);
  });
});

describe("renderComparison", () => {
  it("prints one column per result and n/a for failed measurements", () => {
    const second = validResult();
    second.host.arch = "x64";
    second.measurements.startup = { status: "failed", reason: "x" };
    const table = renderComparison([
      { label: "A", result: validResult() },
      { label: "B", result: second },
    ]);
    expect(table).toContain("arm64 4c 8GB");
    expect(table).toContain("x64 4c 8GB");
    expect(table).toMatch(/startup to healthy \(ms\)\s+500\s+n\/a/);
  });

  it("refuses an invalid input", () => {
    expect(() => renderComparison([{ label: "A", result: {} }])).toThrow(/not a valid result/);
  });
});

describe.skipIf(!built)("benchmark-host script", () => {
  it("writes a valid result without paths or host names in a smoke run", () => {
    const directory = mkdtempSync(join(tmpdir(), "anton-bench-test-"));
    try {
      const out = join(directory, "result.json");
      execFileSync(process.execPath, [script, "--smoke", "--out", out], { stdio: "ignore" });
      const text = readFileSync(out, "utf8");
      expect(validateResult(JSON.parse(text))).toEqual({ ok: true });
      expect(JSON.parse(text).smokeRun).toBe(true);
      expect(text).not.toContain(tmpdir());
      expect(text).not.toContain(directory);

      writeFileSync(join(directory, "b.json"), text);
      const table = execFileSync(
        process.execPath,
        [script, "--compare", out, join(directory, "b.json")],
        {
          encoding: "utf8",
        },
      );
      expect(table).toContain("idle RSS (MB)");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("safety", () => {
  it("tracks children and kills them, leaving none", async () => {
    const { spawn } = await import("node:child_process");
    const { killTracked, liveChildCount, trackChild } = await import("./safety.mjs");
    const child = trackChild(
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }),
    );
    expect(liveChildCount()).toBe(1);
    await killTracked(200);
    expect(liveChildCount()).toBe(0);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  it("maps errors to closed codes and never keeps the message", async () => {
    const { FAILURE_CODES, benchError, failureCode } = await import("./safety.mjs");
    const leaky = Object.assign(new Error("cannot open /Users/x/secret/db"), { code: "ENOENT" });
    expect(failureCode(leaky)).toBe("module_missing");
    expect(failureCode(new Error("/Users/x/y"))).toBe("unknown");
    expect(failureCode(benchError("timeout"))).toBe("timeout");
    for (const error of [leaky, new Error("/Users/x"), benchError("spawn_failed")]) {
      expect(FAILURE_CODES).toContain(failureCode(error));
    }
  });

  it("rejects host strings with escape sequences and strips them when printing", () => {
    const bad = validResult();
    bad.host.cpuModel = "\u001b[31mevil\u001b[0m";
    expect(validateResult(bad).ok).toBe(false);
    expect(() => renderComparison([{ label: "A", result: bad }])).toThrow(/not a valid result/);
    const noisy = validResult();
    noisy.host.arch = "arm64";
    noisy.smokeRun = false;
    expect(renderComparison([{ label: "A", result: noisy }])).not.toContain("\u001b");
  });

  it("stripControl removes escapes", async () => {
    const { stripControl } = await import("./safety.mjs");
    expect(stripControl("a\u001b[2Jb\u0007")).toBe("a[2Jb");
  });

  it("writes without overwriting unless forced and refuses symlinks", async () => {
    const { symlinkSync } = await import("node:fs");
    const { writeResultFile } = await import("./safety.mjs");
    const directory = mkdtempSync(join(tmpdir(), "anton-bench-out-"));
    try {
      const target = join(directory, "r.json");
      writeResultFile(target, "1", false);
      expect(() => writeResultFile(target, "2", false)).toThrow(/--force/);
      writeResultFile(target, "3", true);
      expect(readFileSync(target, "utf8")).toBe("3");
      const link = join(directory, "link.json");
      symlinkSync(target, link);
      expect(() => writeResultFile(link, "4", true)).toThrow(/symbolic/);
      expect(readFileSync(target, "utf8")).toBe("3");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
