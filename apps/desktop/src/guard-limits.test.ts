import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const guard = readFileSync(
  fileURLToPath(new URL("../src-tauri/src/guard.rs", import.meta.url)),
  "utf8",
);
const bridge = readFileSync(
  fileURLToPath(new URL("../../web/src/desktop/desktop-bridge.ts", import.meta.url)),
  "utf8",
);

describe("Rust guard limits equal the JS bridge limits", () => {
  it.each([
    ["MAX_TITLE_CHARS: usize", "MAX_NOTIFY_TITLE_LENGTH", "80"],
    ["MAX_BODY_CHARS: usize", "MAX_NOTIFY_BODY_LENGTH", "200"],
    ["MAX_BADGE: u32", "MAX_BADGE_COUNT", "999"],
  ])("%s", (rustName, jsName, value) => {
    expect(guard).toContain(`${rustName} = ${value};`);
    expect(bridge).toContain(`${jsName} = ${value};`);
  });

  it("limits notifications to 5 per minute and external opens to one per 2 s", () => {
    expect(guard).toContain("NOTIFY_MAX_PER_WINDOW: usize = 5;");
    expect(guard).toContain("EXTERNAL_MIN_GAP_MS: u64 = 2_000;");
  });
});
