import { describe, expect, it } from "vitest";
import { HOME_ASSISTANT_DOMAIN_RISK } from "./risk.js";

describe("domain risk table", () => {
  it("a scene is high because it can set anything, a lock included", () => {
    expect(HOME_ASSISTANT_DOMAIN_RISK["scene"]).toBe("high");
  });
  it("locks, covers, alarms and cameras are high; lights and climate are medium", () => {
    for (const domain of ["lock", "cover", "alarm_control_panel", "camera"]) {
      expect(HOME_ASSISTANT_DOMAIN_RISK[domain]).toBe("high");
    }
    expect(HOME_ASSISTANT_DOMAIN_RISK["light"]).toBe("medium");
    expect(HOME_ASSISTANT_DOMAIN_RISK["climate"]).toBe("medium");
  });
});
