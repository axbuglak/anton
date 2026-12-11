import { conversationIdSchema } from "@anton/shared";

export type AppRoute =
  | { readonly kind: "home" }
  | { readonly kind: "conversation"; readonly id: string }
  | { readonly kind: "memory" }
  | { readonly kind: "approvals" }
  | { readonly kind: "audit" }
  | { readonly kind: "sessions" }
  | { readonly kind: "integrations" }
  | { readonly kind: "tasks" }
  | { readonly kind: "not_found" };

const CONVERSATION_SEGMENT = "c";
const MEMORY_SEGMENT = "memory";
const APPROVALS_SEGMENT = "approvals";
const AUDIT_SEGMENT = "audit";
const SESSIONS_SEGMENT = "sessions";
const INTEGRATIONS_SEGMENT = "integrations";
const TASKS_SEGMENT = "tasks";

// "/" and "/anton/" become "" and "/anton", so a path is always `${base}${rest}`.
function trimBasePath(basePath: string): string {
  return basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
}

/**
 * Maps a location pathname to a route. The pathname is matched as it is and never decoded, so
 * `/c/conv_ab%63` is not_found: an encoded character is not part of an id, and nothing can
 * reach a valid id through decoding tricks.
 */
export function parseRoute(pathname: string, basePath: string): AppRoute {
  const base = trimBasePath(basePath);
  if (pathname !== base && !pathname.startsWith(`${base}/`)) {
    return { kind: "not_found" };
  }
  const rest = pathname.slice(base.length);
  const withoutTrailingSlash = rest.endsWith("/") ? rest.slice(0, -1) : rest;
  if (withoutTrailingSlash === "") {
    return { kind: "home" };
  }
  if (withoutTrailingSlash === `/${MEMORY_SEGMENT}`) {
    return { kind: "memory" };
  }
  if (withoutTrailingSlash === `/${APPROVALS_SEGMENT}`) {
    return { kind: "approvals" };
  }
  if (withoutTrailingSlash === `/${AUDIT_SEGMENT}`) {
    return { kind: "audit" };
  }
  if (withoutTrailingSlash === `/${SESSIONS_SEGMENT}`) {
    return { kind: "sessions" };
  }
  if (withoutTrailingSlash === `/${INTEGRATIONS_SEGMENT}`) {
    return { kind: "integrations" };
  }
  if (withoutTrailingSlash === `/${TASKS_SEGMENT}`) {
    return { kind: "tasks" };
  }
  const [leading, segment, id, ...extra] = withoutTrailingSlash.split("/");
  if (leading !== "" || segment !== CONVERSATION_SEGMENT || extra.length > 0) {
    return { kind: "not_found" };
  }
  const parsedId = conversationIdSchema.safeParse(id);
  return parsedId.success ? { kind: "conversation", id: parsedId.data } : { kind: "not_found" };
}

/** The inverse of `parseRoute`. A not_found route has no page of its own, so it maps to home. */
export function routePath(route: AppRoute, basePath: string): string {
  const base = trimBasePath(basePath);
  if (route.kind === "conversation") {
    return `${base}/${CONVERSATION_SEGMENT}/${encodeURIComponent(route.id)}`;
  }
  if (route.kind === "memory") {
    return `${base}/${MEMORY_SEGMENT}`;
  }
  if (route.kind === "approvals") {
    return `${base}/${APPROVALS_SEGMENT}`;
  }
  if (route.kind === "audit") {
    return `${base}/${AUDIT_SEGMENT}`;
  }
  if (route.kind === "sessions") {
    return `${base}/${SESSIONS_SEGMENT}`;
  }
  if (route.kind === "integrations") {
    return `${base}/${INTEGRATIONS_SEGMENT}`;
  }
  if (route.kind === "tasks") {
    return `${base}/${TASKS_SEGMENT}`;
  }
  return `${base}/`;
}
