import type { Clock } from "@anton/domain";

export function createSystemClock(): Clock {
  return { now: () => new Date() };
}
