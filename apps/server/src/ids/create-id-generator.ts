import type { IdGenerator } from "@anton/domain";
import { prefixedUlid } from "./prefixed-ulid.js";

export function createIdGenerator(): IdGenerator {
  return { next: (prefix) => prefixedUlid(prefix) };
}
