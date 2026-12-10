// Recovery (ADR-0042): revokes every session straight in the database. Console access to the
// machine is the proof of ownership. Stop or keep the server running: the next request of every
// client fails. Restart the server afterwards to get a fresh setup token.
//   pnpm auth:revoke-all
import { createSqliteAuthStore } from "@anton/database";
import { createSystemClock } from "../clock/system-clock.js";
import { loadConfig } from "../config/load-config.js";
import { startDatabase } from "../database/start-database.js";
import { createIdGenerator } from "../ids/create-id-generator.js";

const config = loadConfig(process.env);
const { database } = startDatabase({ path: config.database.path });
try {
  const store = createSqliteAuthStore(database, {
    clock: createSystemClock(),
    ids: createIdGenerator(),
  });
  console.log(
    `Revoked ${String(store.revokeAll())} session(s). Restart the server for a new setup token.`,
  );
} finally {
  database.close();
}
