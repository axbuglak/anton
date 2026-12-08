import type {
  FsVaultChangeSource,
  VaultChangeEvents,
  VaultWatchErrorCode,
} from "@anton/integration-obsidian";
import type { VaultChangeListener, VaultChangeSource, WatchErrorCode } from "@anton/memory";
import { describe, expect, it } from "vitest";

// The adapter in `integrations/obsidian` cannot import the port from `memory`, so it declares its
// own copy. These assertions fail typecheck when the two drift (a changed parameter, a missing
// member, a different error code).
/* eslint-disable @typescript-eslint/no-unnecessary-type-parameters -- the standard exact-equality idiom */
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
/* eslint-enable @typescript-eslint/no-unnecessary-type-parameters */
type Assert<T extends true> = T;

export type PortsMatch = [
  Assert<Equal<VaultChangeEvents, VaultChangeListener>>,
  Assert<Equal<FsVaultChangeSource, VaultChangeSource>>,
  Assert<Equal<VaultWatchErrorCode, WatchErrorCode>>,
];

describe("change source port contract", () => {
  it("is checked at compile time (see the type assertions above)", () => {
    const sample: PortsMatch | undefined = undefined;
    expect(sample).toBeUndefined();
  });
});
