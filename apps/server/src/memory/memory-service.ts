import type { Clock, NoteIndexStats, NoteIndexStore } from "@anton/domain";
import { VaultError } from "@anton/integration-obsidian";
import type { CreateFileRequest, CreatedFile, VaultFs } from "@anton/integration-obsidian";
import { MemoryIndexError } from "@anton/memory";
import type {
  IndexSummary,
  Indexer,
  MemoryStatusErrorCode,
  RunOptions,
  ScanReason,
  SearchHit,
  SearchService,
  VaultWatcher,
  WatcherState,
} from "@anton/memory";

export type ReindexResult =
  | { readonly outcome: "completed"; readonly summary: IndexSummary }
  | { readonly outcome: "already_running" };

export type RunTrigger = ScanReason | "manual";

export interface LastRunStatus {
  /** UTC ISO. */
  readonly finishedAt: string;
  readonly trigger: RunTrigger;
  /** Counts of a completed run, or the fixed code that stopped it. */
  readonly result:
    { readonly summary: IndexSummary } | { readonly errorCode: MemoryStatusErrorCode };
}

export interface RecentError {
  readonly code: MemoryStatusErrorCode;
  readonly at: string;
}

/** Codes, counts and times only: never a path or note text. */
export interface MemoryStatus {
  readonly watcher: WatcherState;
  readonly stats: NoteIndexStats;
  readonly lastRun: LastRunStatus | null;
  readonly recentErrors: readonly RecentError[];
}

/** What the HTTP routes see. Absent entirely when no vault is configured. */
export interface MemoryService {
  /** Single-flight: a call while a manual run is going does not start a second one. */
  reindex(options?: RunOptions): Promise<ReindexResult>;
  search(query: string, limit?: number): readonly SearchHit[];
  /** Read-only note access for the model tools. Every path decision stays in the vault (ADR-0028). */
  readonly notes: Pick<VaultFs, "readNote">;
  /** The derived note index, for retrieval into context (P4-08). A read-only view. */
  readonly noteIndex: Pick<NoteIndexStore, "searchPassages">;
  /**
   * Present only when note creation is configured (opt-in switch and a writable folder, ADR-0033).
   * Creates a new note and indexes it right away. Throws `VaultError`; never overwrites.
   */
  readonly createNote: ((request: CreateFileRequest) => Promise<CreatedNote>) | undefined;
  status(): MemoryStatus;
  /** Starts the catch-up scan and, when enabled, the watcher. Never rejects. Call once, after the server is wired. */
  start(): Promise<void>;
  /** Stops the watcher and waits for work in flight. Safe to call twice. */
  close(): Promise<void>;
}

export interface CreatedNote extends CreatedFile {
  /** False when the note exists but the index update failed: a later scan picks it up. */
  readonly indexed: boolean;
}

export const MAX_RECENT_ERRORS = 5;

export interface MemoryServiceDeps {
  readonly indexer: Indexer;
  readonly search: SearchService;
  readonly noteIndex: Pick<NoteIndexStore, "searchPassages">;
  readonly notes: Pick<VaultFs, "readNote">;
  /** Absent unless note creation is configured. */
  readonly writer?: Pick<VaultFs, "createFile"> | undefined;
  readonly clock: Clock;
  readonly stats: () => NoteIndexStats;
  /** Absent when the watcher is disabled. */
  readonly createWatcher?:
    | ((callbacks: {
        scan: (reason: ScanReason, signal: AbortSignal) => Promise<void>;
        indexNote: (path: string, options: { readonly keepIfGone: boolean }) => Promise<unknown>;
        onError: (code: MemoryStatusErrorCode) => void;
      }) => VaultWatcher)
    | undefined;
}

function errorCodeOf(error: unknown): MemoryStatusErrorCode {
  return error instanceof MemoryIndexError ? error.code : "scan_failed";
}

function createNote(deps: MemoryServiceDeps, isClosed: () => boolean): MemoryService["createNote"] {
  const writer = deps.writer;
  if (writer === undefined) return undefined;
  return async (request) => {
    // After close() the index and watcher are gone: no new writes.
    if (isClosed()) throw new VaultError("vault_unavailable");
    const created = await writer.createFile(request);
    // The note is on disk and complete from here on. Indexing goes through the same queue as the
    // watcher, which shares one call for a path that is still waiting. A failure only delays
    // searchability until the next scan, so it is not an error of the creation.
    const outcome = await deps.indexer
      .indexNote(created.path, { keepIfGone: true })
      .catch(() => "failed" as const);
    return { ...created, indexed: outcome === "indexed" || outcome === "unchanged" };
  };
}

export function assembleMemoryService(deps: MemoryServiceDeps): MemoryService {
  let running = false;
  let started = false;
  let closed = false;
  const stopScans = new AbortController();
  let lastRun: LastRunStatus | null = null;
  let recentErrors: RecentError[] = [];
  let watcher: VaultWatcher | undefined;
  let startupScan: Promise<void> | undefined;

  const nowIso = (): string => deps.clock.now().toISOString();

  function recordError(code: MemoryStatusErrorCode): void {
    recentErrors = [{ code, at: nowIso() }, ...recentErrors].slice(0, MAX_RECENT_ERRORS);
  }

  async function run(trigger: RunTrigger, options?: RunOptions): Promise<IndexSummary> {
    try {
      const summary = await deps.indexer.rebuildAll(options);
      lastRun = { finishedAt: nowIso(), trigger, result: { summary } };
      return summary;
    } catch (error) {
      const code = errorCodeOf(error);
      lastRun = { finishedAt: nowIso(), trigger, result: { errorCode: code } };
      recordError(code);
      throw error;
    }
  }

  return {
    async reindex(options) {
      if (running) {
        return { outcome: "already_running" };
      }
      running = true;
      try {
        return { outcome: "completed", summary: await run("manual", options) };
      } finally {
        running = false;
      }
    },

    search: (query, limit) => deps.search.search(query, limit),

    notes: deps.notes,

    noteIndex: deps.noteIndex,

    createNote: createNote(deps, () => closed),

    status: () => ({
      watcher: watcher?.state() ?? "disabled",
      stats: deps.stats(),
      lastRun,
      recentErrors,
    }),

    async start() {
      // After close() a start would open handles nobody closes.
      if (started || closed) return;
      started = true;
      const scan = async (reason: ScanReason, signal?: AbortSignal): Promise<void> => {
        // Already recorded by `run`; the watcher only needs to know it failed.
        await run(reason, { signal: signal ?? stopScans.signal }).then(
          () => undefined,
          () => undefined,
        );
      };
      if (deps.createWatcher === undefined) {
        // No watcher, but changes made while Anton was off are still picked up once.
        startupScan = scan("startup");
        return;
      }
      watcher = deps.createWatcher({
        scan,
        indexNote: (path, options) => deps.indexer.indexNote(path, options),
        onError: recordError,
      });
      await watcher.start();
    },

    async close() {
      closed = true;
      stopScans.abort();
      await watcher?.close();
      await startupScan;
    },
  };
}
