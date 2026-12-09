// DEV ONLY (`pnpm --filter @anton/server dev:seed-memories`): puts a few PENDING memories into the
// database named by ANTON_DATABASE_PATH, so the review queue in the web UI can be tried before
// `memory.remember` can run (P5-01). Memory text here is fixed and fake. The path must be given
// explicitly (there is no default) and the script refuses NODE_ENV=production.
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { createSqliteMemoryRepository, migrateDatabase, openDatabase } from "@anton/database";
import type { NewMemory } from "@anton/domain";
import { createSystemClock } from "../clock/system-clock.js";
import { createIdGenerator } from "../ids/create-id-generator.js";
import { DevOnlyError } from "./prepare-dev-env.js";

const DATABASE_PATH_VARIABLE = "ANTON_DATABASE_PATH";
const EXIT_CODE_FAILURE = 1;

// Origins that cannot be confirmed on arrival, so each one lands in the review queue.
const SEEDS: readonly NewMemory[] = [
  {
    content: "Seeded: the user prefers short answers.",
    category: "semantic",
    origin: "model_inference",
    source: { type: "conversation", ref: "conv_SEED1", conversationId: null },
    actor: "system",
  },
  {
    content: "Seeded: a note imported from the vault says the garden plan is due in May.",
    category: "episodic",
    origin: "imported",
    source: { type: "note", ref: "Garden/Plan.md", conversationId: null },
    actor: "system",
  },
  {
    // Hostile on purpose: the UI must show it as inert text.
    content: 'Seeded probe: <img src=x onerror="alert(1)"> [[Wiki Link]] [x](javascript:alert(1))',
    category: "semantic",
    origin: "model_inference",
    source: { type: "conversation", ref: "conv_SEED1", conversationId: null },
    actor: "system",
  },
];

/** Existing memories above this count mean the database is not a throwaway one. */
export const MAX_EXISTING_MEMORIES = 20;
const FORCE_FLAG = "--force";
const CONFIRM_FLAG = "--confirm";

export class SeedRefusedError extends Error {}

/**
 * Decides whether seeding may write. Pure, so the refusals are tested. It refuses without
 * `--confirm`, and refuses a database that holds a confirmed memory or many memories that are
 * not seeds (a real one), unless `--force`.
 */
export function checkSeedAllowed(
  args: readonly string[],
  existing: readonly { readonly reviewStatus: string; readonly content: string }[],
): void {
  if (!args.includes(CONFIRM_FLAG)) {
    throw new SeedRefusedError(`Add ${CONFIRM_FLAG} to write fake memories into the database.`);
  }
  if (args.includes(FORCE_FLAG)) return;
  const seedTexts = new Set(SEEDS.map((seed) => seed.content));
  const others = existing.filter((memory) => !seedTexts.has(memory.content));
  if (
    others.some((memory) => memory.reviewStatus === "confirmed") ||
    others.length > MAX_EXISTING_MEMORIES
  ) {
    throw new SeedRefusedError(
      `This database holds memories that are not seeds, so it may be a real one. Use a throwaway ANTON_DATABASE_PATH, or add ${FORCE_FLAG}.`,
    );
  }
}

function main(): void {
  if (process.env["NODE_ENV"] === "production") throw new DevOnlyError();
  const path = process.env[DATABASE_PATH_VARIABLE]?.trim();
  if (path === undefined || path === "") {
    throw new Error(`Set ${DATABASE_PATH_VARIABLE} to the database that pnpm dev:fake uses.`);
  }
  const args = process.argv.slice(2);
  if (!args.includes(CONFIRM_FLAG)) checkSeedAllowed(args, []);
  console.log(`Seeding the database file "${basename(path)}".`);
  const database = openDatabase({ path });
  try {
    migrateDatabase(database, {});
    const repository = createSqliteMemoryRepository(database, {
      clock: createSystemClock(),
      ids: createIdGenerator(),
      hashContent: (text) => createHash("sha256").update(text).digest("hex"),
    });
    const existing = ["pending_review", "confirmed", "rejected"].flatMap(
      (status) => repository.list({ status: status as "confirmed" }, { limit: 200 }).items,
    );
    checkSeedAllowed(args, existing);
    let created = 0;
    for (const seed of SEEDS) {
      // A second run finds the same text and creates nothing.
      if (repository.findIdentical(seed.content) === null) {
        repository.create(seed);
        created += 1;
      }
    }
    console.log(`Seeded ${String(created)} pending memories.`);
  } finally {
    database.close();
  }
}

if (process.argv[1] !== undefined && process.argv[1].endsWith("seed-memories.ts")) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Seeding failed.");
    process.exit(EXIT_CODE_FAILURE);
  }
}
