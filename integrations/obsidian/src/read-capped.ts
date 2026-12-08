import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isMissing } from "./resolve-vault-path.js";
import { VaultError } from "./vault-errors.js";

export interface FileIdentity {
  readonly ino: number;
  readonly dev: number;
}

/**
 * Reads a whole note, at most `limit` bytes. The file is opened non-blocking (a FIFO swapped in
 * after the check cannot hang the server), and the opened handle must be a regular file with the
 * identity seen by the earlier stat. Reads loop until EOF, and stop at `limit + 1` bytes so a
 * file that grew after the stat is caught.
 */
export async function readCapped(
  absolute: string,
  limit: number,
  expected: FileIdentity,
): Promise<string> {
  let handle;
  try {
    handle = await open(absolute, constants.O_RDONLY | constants.O_NONBLOCK);
    const opened = await handle.stat();
    if (!opened.isFile() || opened.ino !== expected.ino || opened.dev !== expected.dev) {
      throw new VaultError("io_error");
    }
    const buffer = Buffer.alloc(limit + 1);
    let total = 0;
    while (total <= limit) {
      const { bytesRead } = await handle.read(buffer, total, limit + 1 - total, total);
      if (bytesRead === 0) {
        break;
      }
      total += bytesRead;
    }
    if (total > limit) {
      throw new VaultError("too_large");
    }
    return buffer.subarray(0, total).toString("utf8");
  } catch (error) {
    if (error instanceof VaultError) {
      throw error;
    }
    throw new VaultError(isMissing(error) ? "not_found" : "io_error");
  } finally {
    await handle?.close();
  }
}
