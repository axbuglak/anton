import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import {
  DEFAULT_POLICY_CONFIG,
  MAX_POLICY_FILE_BYTES,
  PolicyConfigError,
  parsePolicyConfig,
} from "./policy-config.js";
import type { PolicyConfig } from "./policy-config.js";

/**
 * Reads at most the size cap plus one byte from an already opened regular file. There is no
 * stat-then-read gap: the cap is enforced on the bytes actually read, so a file that grows, a
 * FIFO or a device such as /dev/zero can never be read without bound. `O_NONBLOCK` keeps the open
 * of a FIFO from hanging, and the `isFile` check on the open descriptor refuses it afterwards.
 */
function readCapped(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new PolicyConfigError("unreadable");
    const buffer = Buffer.alloc(MAX_POLICY_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > MAX_POLICY_FILE_BYTES) throw new PolicyConfigError("too_large");
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads the policy file ONCE, at startup. No path means the built-in defaults. A path that cannot
 * be read, is not a regular file, is too large, or does not validate throws `PolicyConfigError` and
 * the server does not start: a policy the user wrote but the server could not apply must never
 * silently become the defaults (fail closed, ADR-0037). Nothing watches the file, so the model
 * cannot cause a reload.
 */
export function loadPolicyConfig(path: string | undefined): PolicyConfig {
  if (path === undefined) return DEFAULT_POLICY_CONFIG;
  let text: string;
  try {
    text = readCapped(path);
  } catch (error) {
    if (error instanceof PolicyConfigError) throw error;
    throw new PolicyConfigError("unreadable");
  }
  return parsePolicyConfig(text);
}
