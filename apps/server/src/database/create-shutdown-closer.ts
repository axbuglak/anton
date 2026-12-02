import type { SqliteDatabase } from "@anton/database";
import type { Closable } from "../lifecycle/graceful-shutdown.js";

/**
 * Stops the HTTP server first so in-flight requests finish while the database is still open,
 * then closes the database, even when the server fails to close.
 */
export function createShutdownCloser(
  app: Closable,
  database: Pick<SqliteDatabase, "close">,
): Closable {
  return {
    async close() {
      try {
        await app.close();
      } finally {
        database.close();
      }
    },
  };
}
