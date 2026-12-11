import { createSqliteAuditLog } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import type { AuditSink, Clock } from "@anton/domain";
import {
  createScheduleService,
  createSqliteJobQueue,
  createSqliteScheduleStore,
} from "@anton/jobs";
import { createIdGenerator } from "../ids/create-id-generator.js";
import type { TaskApiDeps } from "./task-routes.js";

export interface TaskRig {
  readonly deps: TaskApiDeps;
  readonly store: ReturnType<typeof createSqliteScheduleStore>;
  readonly audit: ReturnType<typeof createSqliteAuditLog>;
}

/** The dashboard dependencies over a real SQLite database. `wrapAudit` lets a test make audit fail. */
export function taskRigFor(
  database: SqliteDatabase,
  options: {
    readonly clock?: Clock;
    readonly wrapAudit?: (audit: AuditSink) => AuditSink;
  } = {},
): TaskRig {
  const clock = options.clock ?? { now: () => new Date() };
  const ids = createIdGenerator();
  const audit = createSqliteAuditLog(database, { clock, ids });
  const store = createSqliteScheduleStore(database, { clock, ids });
  return {
    store,
    audit,
    deps: {
      queue: createSqliteJobQueue(database, { clock, ids }),
      schedules: createScheduleService({ store, clock }),
      audit: options.wrapAudit === undefined ? audit : options.wrapAudit(audit),
      clock,
    },
  };
}
