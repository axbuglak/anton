import type { EntityAllowlist } from "./config.js";

/**
 * The allowlist as questions. Everything not listed is simply not there: callers cannot tell an
 * entity that is not listed from one that does not exist, so nothing can be enumerated.
 */
export interface EntityPolicy {
  canRead(entityId: string): boolean;
  /** True when the entity is listed AND the service is listed for it. */
  canCall(entityId: string, service: string): boolean;
  /** The readable entity ids, sorted. */
  readable(): readonly string[];
  /** Allowed services per entity, for a listing and for the policy engine's scoped rule. */
  servicesOf(entityId: string): readonly string[];
}

export function createEntityPolicy(entities: EntityAllowlist): EntityPolicy {
  // A copy with own keys only: an id such as `constructor.x` cannot reach an inherited member.
  const table = new Map(Object.entries(entities));
  return {
    canRead: (entityId) => table.get(entityId)?.read === true,
    canCall: (entityId, service) => table.get(entityId)?.services.includes(service) === true,
    readable: () =>
      [...table.entries()]
        .filter(([, entry]) => entry.read)
        .map(([id]) => id)
        .sort(),
    servicesOf: (entityId) => [...(table.get(entityId)?.services ?? [])],
  };
}

/** The domain part of an entity id (`light` of `light.kitchen`). */
export function domainOf(entityId: string): string {
  return entityId.slice(0, entityId.indexOf("."));
}
