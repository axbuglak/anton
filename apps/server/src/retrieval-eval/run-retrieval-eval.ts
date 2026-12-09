import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { migrateDatabase, openDatabase, createSqliteMemoryRepository } from "@anton/database";
import { createKeywordRetriever } from "@anton/memory";
import { createLogger } from "../logging/create-logger.js";
import { createMemoryService } from "../memory/create-memory-service.js";
import { EVAL_NOTES, EVAL_QUESTIONS } from "./eval-data.js";
import type { EvalNote, EvalQuestion } from "./eval-data.js";

// Runs the keyword retriever over a GENERATED vault and a temp database, and reports how often the
// expected note is among the first results. Never touches a real vault or the configured database.

export interface QuestionResult {
  readonly question: string;
  readonly language: EvalQuestion["language"];
  readonly expectedPath: string;
  /** 1-based rank of the expected note, or null when it was not retrieved. */
  readonly rank: number | null;
}

export interface EvalReport {
  readonly total: number;
  readonly maxItems: number;
  readonly hitAt1: number;
  readonly hitAt3: number;
  readonly hitAtK: number;
  readonly misses: readonly QuestionResult[];
  readonly results: readonly QuestionResult[];
}

export interface EvalOptions {
  readonly maxItems: number;
  readonly notes?: readonly EvalNote[];
  readonly questions?: readonly EvalQuestion[];
}

const RANK_ONE = 1;
const RANK_THREE = 3;
const FIXED_TIME = new Date("2026-01-01T00:00:00.000Z");

export async function runRetrievalEval(options: EvalOptions): Promise<EvalReport> {
  const notes = options.notes ?? EVAL_NOTES;
  const questions = options.questions ?? EVAL_QUESTIONS;
  const directory = mkdtempSync(join(tmpdir(), "anton-retrieval-eval-"));
  const database = openDatabase({ path: join(directory, "eval.sqlite") });
  try {
    const vaultPath = join(directory, "vault");
    for (const note of notes) {
      const absolute = join(vaultPath, note.path);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, note.content);
    }
    migrateDatabase(database);
    const service = await createMemoryService({
      obsidian: {
        vaultPath,
        excludedFolders: [],
        watch: false,
        writeEnabled: false,
        writableFolders: [],
      },
      database,
      clock: { now: () => FIXED_TIME },
      logger: createLogger({ level: "silent", secretValues: [] }),
    });
    if (service === undefined) throw new Error("The eval vault could not be opened.");
    await service.reindex();
    const retriever = createKeywordRetriever({
      notes: service.noteIndex,
      memories: createSqliteMemoryRepository(database, {
        clock: { now: () => FIXED_TIME },
        ids: { next: (prefix) => `${prefix}_eval` },
        hashContent: () => "0".repeat(64),
      }),
    });
    const results = questions.map((entry): QuestionResult => {
      const items = retriever.retrieve({ queryText: entry.question, maxItems: options.maxItems });
      const index = items.findIndex((item) => item.sourceRef === entry.expectedPath);
      return {
        question: entry.question,
        language: entry.language,
        expectedPath: entry.expectedPath,
        rank: index === -1 ? null : index + 1,
      };
    });
    await service.close();
    return summarize(results, options.maxItems);
  } finally {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function summarize(results: readonly QuestionResult[], maxItems: number): EvalReport {
  const within = (limit: number): number =>
    results.filter((result) => result.rank !== null && result.rank <= limit).length;
  return {
    total: results.length,
    maxItems,
    hitAt1: within(RANK_ONE),
    hitAt3: within(RANK_THREE),
    hitAtK: within(maxItems),
    misses: results.filter((result) => result.rank === null),
    results,
  };
}
