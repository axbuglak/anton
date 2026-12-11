/** Injected so repositories never read the system clock and tests stay deterministic. */
export interface Clock {
  now(): Date;
}

export type IdPrefix =
  | "conv"
  | "msg"
  | "run"
  | "exec"
  | "mem"
  | "apr"
  | "aud"
  | "ses"
  | "job"
  | "jat"
  | "sch"
  | "ntf"
  | "psb";

/** Returns a prefixed ULID such as `conv_01J...`. */
export interface IdGenerator {
  next(prefix: IdPrefix): string;
}
