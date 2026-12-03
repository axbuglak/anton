import {
  ESTIMATE_SAFETY_MARGIN,
  LATIN1_CHARS_PER_TOKEN,
  NON_LATIN1_CHARS_PER_TOKEN,
  type TokenEstimator,
} from "./types.js";

const LAST_LATIN1_CODE_UNIT = 0xff;

/**
 * A pessimistic character-class estimate: UTF-16 units are counted by class (Latin-1 versus
 * everything else), divided by the per-class chars-per-token constants, multiplied by the safety
 * margin and rounded up. Pure and deterministic. Calibrated against real usage in the live checks.
 *
 * Astral characters are two UTF-16 units and lone surrogates are one: both count as non-Latin,
 * so the result is always a finite non-negative integer.
 */
export function createHeuristicEstimator(): TokenEstimator {
  return (text) => {
    let latin1Units = 0;
    for (let index = 0; index < text.length; index += 1) {
      if (text.charCodeAt(index) <= LAST_LATIN1_CODE_UNIT) {
        latin1Units += 1;
      }
    }
    const otherUnits = text.length - latin1Units;
    const rawTokens =
      latin1Units / LATIN1_CHARS_PER_TOKEN + otherUnits / NON_LATIN1_CHARS_PER_TOKEN;
    return Math.ceil(rawTokens * ESTIMATE_SAFETY_MARGIN);
  };
}
