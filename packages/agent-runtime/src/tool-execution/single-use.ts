/**
 * Holds a value that may be taken once. A second `take` throws, so an approved, validated input
 * cannot be replayed by accident (ADR-0021: `ValidatedInput` itself is replayable).
 */
export interface SingleUse<T> {
  take(): T;
}

// Fixed text: the held value (tool arguments) must never reach a message.
const ALREADY_TAKEN_MESSAGE = "The single-use value was already taken.";

export class SingleUseAlreadyTakenError extends Error {
  constructor() {
    super(ALREADY_TAKEN_MESSAGE);
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
  }
}

export function createSingleUse<T>(value: T): SingleUse<T> {
  let held: { readonly value: T } | undefined = { value };
  return {
    take() {
      if (held === undefined) throw new SingleUseAlreadyTakenError();
      const { value: taken } = held;
      // Dropping the reference also lets the arguments be collected once the call has started.
      held = undefined;
      return taken;
    },
  };
}
