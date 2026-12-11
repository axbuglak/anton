import {
  CorruptRowError,
  MCP_PIN_STATUSES,
  MCP_SUSPICIOUS_CODES,
  RepositoryError,
  assertValidMcpServerId,
  assertValidMcpServerPin,
  type McpPinStore,
  type McpServerPin,
  type McpSuspiciousCode,
  type McpToolPin,
} from "@anton/domain";
import { z } from "zod";
import { isoUtcTimestampSchema, readColumn, type SqlRow } from "../chat/row-columns.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { withTransaction } from "../with-transaction.js";

// Extended result codes of node:sqlite constraint errors (check, primary key, unique, foreign key,
// not null, trigger). Anything else (a busy or locked database, a closed handle) is not "invalid".
const CONSTRAINT_CODES = new Set([275, 1555, 2067, 787, 1299, 1811]);

function isConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "errcode" in error &&
    typeof error.errcode === "number" &&
    CONSTRAINT_CODES.has(error.errcode)
  );
}

const hashSchema = z.string().regex(/^[0-9a-f]{64}$/);

function codesOf(row: SqlRow): McpSuspiciousCode[] {
  const text = readColumn(row, "suspicious_codes", z.string());
  if (text === "") return [];
  const codes = text.split(",");
  const known = new Set<string>(MCP_SUSPICIOUS_CODES);
  if (!codes.every((code) => known.has(code))) {
    throw new CorruptRowError(String(row["server_id"]), "suspicious_codes");
  }
  return codes as McpSuspiciousCode[];
}

/** The SQLite pin store (ADR-0046). `save` replaces a server's whole pin in one transaction. */
export function createSqliteMcpPinStore(db: SqliteDatabase): McpPinStore {
  const readServer = db.prepare(
    "SELECT server_id, identity_hash, tool_list_hash, updated_at FROM mcp_server_pins WHERE server_id = ?",
  );
  const readTools = db.prepare(
    `SELECT server_id, tool_name, definition_hash, status, suspicious_codes
     FROM mcp_tool_pins WHERE server_id = ? ORDER BY tool_name`,
  );
  const upsertServer = db.prepare(
    `INSERT INTO mcp_server_pins (server_id, identity_hash, tool_list_hash, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (server_id) DO UPDATE SET identity_hash = excluded.identity_hash,
       tool_list_hash = excluded.tool_list_hash, updated_at = excluded.updated_at`,
  );
  const deleteTools = db.prepare("DELETE FROM mcp_tool_pins WHERE server_id = ?");
  const insertTool = db.prepare(
    `INSERT INTO mcp_tool_pins (server_id, tool_name, definition_hash, status, suspicious_codes)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const readHash = db.prepare("SELECT tool_list_hash FROM mcp_server_pins WHERE server_id = ?");
  const listIds = db.prepare("SELECT server_id FROM mcp_server_pins ORDER BY server_id");
  const deleteServer = db.prepare("DELETE FROM mcp_server_pins WHERE server_id = ?");

  return {
    get(serverId) {
      assertValidMcpServerId(serverId);
      const row = readServer.get(serverId);
      if (row === undefined) return undefined;
      const tools: McpToolPin[] = readTools.all(serverId).map((toolRow) => ({
        name: readColumn(toolRow, "tool_name", z.string()),
        definitionHash: readColumn(toolRow, "definition_hash", hashSchema),
        status: readColumn(toolRow, "status", z.enum(MCP_PIN_STATUSES)),
        suspiciousCodes: codesOf(toolRow),
      }));
      return {
        serverId,
        identityHash: readColumn(row, "identity_hash", hashSchema),
        toolListHash: readColumn(row, "tool_list_hash", hashSchema),
        updatedAt: readColumn(row, "updated_at", isoUtcTimestampSchema),
        tools,
      };
    },

    save(pin: McpServerPin, guard) {
      assertValidMcpServerPin(pin);
      try {
        return withTransaction(db, (): "saved" | "stale" => {
          if (guard !== undefined) {
            const current = readHash.get(pin.serverId);
            if (current?.["tool_list_hash"] !== guard.expectedToolListHash) return "stale";
          }
          upsertServer.run(pin.serverId, pin.identityHash, pin.toolListHash, pin.updatedAt);
          deleteTools.run(pin.serverId);
          for (const tool of pin.tools) {
            insertTool.run(
              pin.serverId,
              tool.name,
              tool.definitionHash,
              tool.status,
              tool.suspiciousCodes.join(","),
            );
          }
          guard?.inTransaction?.();
          return "saved";
        });
      } catch (error) {
        if (error instanceof RepositoryError || !isConstraintError(error)) throw error;
        // A constraint the checks above should have caught: fixed text, never the SQLite message.
        throw new RepositoryError("invalid_mcp_pin");
      }
    },

    remove(serverId) {
      assertValidMcpServerId(serverId);
      deleteServer.run(serverId);
    },

    listServerIds() {
      return listIds.all().map((row) => readColumn(row, "server_id", z.string()));
    },
  };
}
