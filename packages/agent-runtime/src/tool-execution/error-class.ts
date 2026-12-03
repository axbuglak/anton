const FALLBACK_ERROR_CLASS = "Error";
const SAFE_CLASS_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;

/**
 * Only the class name, and only when it looks like one: the value is logged and persisted, and
 * neither `error.name` nor `error.message` is under the application's control (a tool, a policy
 * gate or a repository can put anything there).
 */
export function readErrorClass(error: unknown): string {
  try {
    if (typeof error !== "object" || error === null) return FALLBACK_ERROR_CLASS;
    const name: unknown = error.constructor.name;
    return typeof name === "string" && SAFE_CLASS_NAME.test(name) ? name : FALLBACK_ERROR_CLASS;
  } catch {
    return FALLBACK_ERROR_CLASS;
  }
}
