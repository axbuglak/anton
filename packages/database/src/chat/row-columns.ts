import { CorruptRowError, isWithinJsonBounds, type SerializedKind } from "@anton/domain";
import { z } from "zod";

/** What `node:sqlite` returns for one row. Columns are checked one by one. */
export type SqlRow = Readonly<Record<string, unknown>>;

// Matches the CHECK in migration 0001: the text must survive a parse and format round trip.
export const isoUtcTimestampSchema = z.string().refine((value) => {
  const time = new Date(value);
  return !Number.isNaN(time.getTime()) && time.toISOString() === value;
});

export function rowIdOf(row: SqlRow): string {
  const id = row["id"];
  return typeof id === "string" ? id : "unknown";
}

/**
 * Validates one column. A failure names only the row id and the column: the
 * Zod error would quote the stored value, which is personal data. Anything the
 * schema throws (it should not) is corruption too, never a raw error.
 */
export function readColumn<T>(row: SqlRow, column: string, schema: z.ZodType<T>): T {
  try {
    const parsed = schema.safeParse(row[column]);
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    // Falls through to the corruption error below.
  }
  throw new CorruptRowError(rowIdOf(row), column);
}

/**
 * Parses a JSON text column. Text over the write-side limits is refused before
 * parsing, so a planted 50 MB or 1500-level row cannot cost memory or stack.
 * Invalid JSON and a schema mismatch are both corruption.
 */
export function readJsonColumn<T>(
  row: SqlRow,
  column: string,
  schema: z.ZodType<T>,
  kind: SerializedKind,
): T {
  const text = readColumn(row, column, z.string());
  if (!isWithinJsonBounds(text, kind)) {
    throw new CorruptRowError(rowIdOf(row), column);
  }
  return readColumn({ id: row["id"], [column]: parseJson(row, column, text) }, column, schema);
}

function parseJson(row: SqlRow, column: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new CorruptRowError(rowIdOf(row), column);
  }
}
