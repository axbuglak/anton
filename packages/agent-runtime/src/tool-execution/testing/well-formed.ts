const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** `String.prototype.isWellFormed` needs ES2024 typings, which this package does not target. */
export function isWellFormed(text: string): boolean {
  return !LONE_SURROGATE.test(text);
}
