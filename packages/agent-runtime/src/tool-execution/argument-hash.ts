import { createHash } from "node:crypto";

// The version prefix lets a later hash format coexist with this one (ADR-0022).
const HASH_DOMAIN = "anton.tool-args.v1";

/**
 * SHA-256 (hex) over the tool ID and the canonical argument text, so an approval for one tool
 * never fits another. `canonical` is `canonicalJson` of the parsed input, not of the raw model JSON.
 */
export function hashArguments(toolId: string, canonical: string): string {
  return createHash("sha256").update(`${HASH_DOMAIN}\n${toolId}\n${canonical}`).digest("hex");
}
