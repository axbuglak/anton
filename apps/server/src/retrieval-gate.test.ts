import { describe, expect, it } from "vitest";
import { gatedNoteIndex } from "./start-server.js";

describe("gatedNoteIndex", () => {
  const hit = [{ path: "A.md" }];
  const memory = (active: boolean) =>
    ({
      isActive: () => active,
      noteIndex: { searchPassages: () => hit },
    }) as never;

  it("passes the note index through while the integration is on and is empty while it is off", () => {
    const on = gatedNoteIndex(memory(true));
    expect(on?.searchPassages(["q"], 3)).toEqual(hit);
    const off = gatedNoteIndex(memory(false));
    expect(off?.searchPassages(["q"], 3)).toEqual([]);
  });

  it("is absent without a vault, so confirmed-memory retrieval is untouched", () => {
    expect(gatedNoteIndex(undefined)).toBeUndefined();
  });
});
