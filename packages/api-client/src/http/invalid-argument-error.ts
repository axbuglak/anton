/** A caller passed a value the client refuses to send. Thrown before any network call. */
export class InvalidArgumentError extends TypeError {
  readonly argument: string;

  constructor(argument: string, options?: ErrorOptions) {
    // The message names the argument only, never its value, so it is safe to log.
    super(`Invalid argument: ${argument}`, options);
    this.name = "InvalidArgumentError";
    this.argument = argument;
  }
}
