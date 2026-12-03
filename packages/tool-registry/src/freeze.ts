/**
 * Freezes an object graph in place and returns it. Cycles and shared nodes are tolerated.
 * Typed arrays and other ArrayBuffer views are left alone (freezing a non-empty one throws).
 * Accessor properties are never invoked, so freezing cannot run caller code.
 */
export function deepFreeze<T>(value: T): T {
  const seen = new Set<object>();
  // Iterative on purpose: a deeply nested value must not overflow the call stack.
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!isFreezable(node) || seen.has(node)) continue;
    seen.add(node);
    Object.freeze(node);
    for (const child of ownDataValues(node)) pending.push(child);
  }
  return value;
}

function isFreezable(value: unknown): value is object {
  return typeof value === "object" && value !== null && !ArrayBuffer.isView(value);
}

function ownDataValues(node: object): unknown[] {
  const values: unknown[] = [];
  for (const key of Reflect.ownKeys(node)) {
    const descriptor = Object.getOwnPropertyDescriptor(node, key);
    if (descriptor !== undefined && "value" in descriptor) values.push(descriptor.value as unknown);
  }
  return values;
}
