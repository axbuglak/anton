// Benchmark for the FTS5 index (P4-03, spec 17.3). Entry point only: it generates a synthetic vault
// and a temp database in the OS temp directory, prints counts and timings, and removes both.
// It never touches a real vault or the configured database, and never prints note text or paths.
//   pnpm memory:bench [noteCount]
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toRetrievalTerms } from "@anton/memory";
import { migrateDatabase, openDatabase } from "@anton/database";
import { createLogger } from "../logging/create-logger.js";
import { createMemoryService } from "../memory/create-memory-service.js";

const DEFAULT_NOTE_COUNT = 5000;
const FOLDERS = 50;
const SECTIONS_PER_NOTE = 4;
const QUERIES = ["garten", "привіт", "tomatoes", "straße planung", "проєкт", "unlikelyterm"];
const QUERY_REPEATS = 200;
const RETRIEVAL_REPEATS = 30;
const MAX_RETRIEVAL_CANDIDATES = 40;

// A fixed pseudo-random generator, so every run builds the same vault.
function createRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
}

const WORDS = [
  ..."garten haus straße mädchen über planung projekt wetter küche buch".split(" "),
  ..."привіт київ проєкт нотатка їжак школа місто річка книга погода".split(" "),
  ..."привет заметка ёлка река город погода книга проект".split(" "),
  ..."tomatoes garden project meeting notes weather kitchen book plan idea".split(" "),
];

function sentence(random: () => number, words: number): string {
  return Array.from({ length: words }, () => WORDS[Math.floor(random() * WORDS.length)]).join(" ");
}

function noteText(random: () => number, index: number): string {
  const sections = Array.from(
    { length: SECTIONS_PER_NOTE },
    (_, section) =>
      `## Section ${String(section)}\n\n${sentence(random, 60)}.\n\n${sentence(random, 40)}.`,
  );
  return `---\ntags: [bench, t${String(index % 20)}]\n---\n# Note ${String(index)} ${sentence(random, 3)}\n\n${sections.join("\n\n")}\n`;
}

function percentile(sorted: number[], fraction: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;
}

const noteCount = Number(process.argv[2] ?? DEFAULT_NOTE_COUNT);
if (!Number.isInteger(noteCount) || noteCount < 1 || noteCount > 100_000) {
  console.error("The note count must be an integer from 1 to 100000.");
  process.exit(1);
}

const directory = mkdtempSync(join(tmpdir(), "anton-memory-bench-"));
try {
  const vaultPath = join(directory, "vault");
  const random = createRandom(42);
  let totalChars = 0;
  for (let index = 0; index < noteCount; index += 1) {
    const folder = join(vaultPath, `folder-${String(index % FOLDERS)}`);
    if (index < FOLDERS) mkdirSync(folder, { recursive: true });
    const text = noteText(random, index);
    totalChars += text.length;
    writeFileSync(join(folder, `note-${String(index)}.md`), text);
  }

  const database = openDatabase({ path: join(directory, "bench.sqlite") });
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
    clock: { now: () => new Date() },
    logger: createLogger({ level: "silent", secretValues: [] }),
  });
  if (service === undefined) throw new Error("The benchmark vault could not be opened.");

  const first = performance.now();
  const firstRun = await service.reindex();
  const firstMs = performance.now() - first;
  const second = performance.now();
  await service.reindex();
  const secondMs = performance.now() - second;

  const chunks = Number(database.prepare("SELECT count(*) AS n FROM note_chunks").get()?.["n"]);
  console.log(
    `notes: ${String(noteCount)}  chars: ${String(totalChars)}  chunks: ${String(chunks)}`,
  );
  console.log(`first index (cold): ${firstMs.toFixed(0)} ms  ${JSON.stringify(firstRun)}`);
  console.log(`second index (all unchanged): ${secondMs.toFixed(0)} ms`);

  for (const query of QUERIES) {
    const timings: number[] = [];
    let hits = 0;
    for (let repeat = 0; repeat < QUERY_REPEATS; repeat += 1) {
      const start = performance.now();
      hits = service.search(query).length;
      timings.push(performance.now() - start);
    }
    timings.sort((a, b) => a - b);
    console.log(
      `query ${JSON.stringify(query)}: hits ${String(hits)}  p50 ${percentile(timings, 0.5).toFixed(2)} ms  p95 ${percentile(timings, 0.95).toFixed(2)} ms`,
    );
  }
  // Retrieval query (P4-08): the OR query of the keyword retriever over the same index.
  const retrievalQueries = [
    "garden project meeting notes weather kitchen book plan idea",
    "tomatoes straße planung",
  ];
  for (const query of retrievalQueries) {
    const timings: number[] = [];
    for (let repeat = 0; repeat < RETRIEVAL_REPEATS; repeat += 1) {
      const start = performance.now();
      service.noteIndex.searchPassages(toRetrievalTerms(query), MAX_RETRIEVAL_CANDIDATES);
      timings.push(performance.now() - start);
    }
    timings.sort((a, b) => a - b);
    console.log(
      `retrieval ${JSON.stringify(query)}: p50 ${percentile(timings, 0.5).toFixed(2)} ms  p95 ${percentile(timings, 0.95).toFixed(2)} ms`,
    );
  }
  database.close();
} finally {
  rmSync(directory, { recursive: true, force: true });
}
