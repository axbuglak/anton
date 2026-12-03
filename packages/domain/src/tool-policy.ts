/** Risk tiers from spec 9.4. The tool declares its default tier, the policy engine decides. */
export const RISK_LEVELS = ["low", "medium", "high"] as const;

export type RiskLevel = (typeof RISK_LEVELS)[number];

/** Permission names from spec 9.3. A tool declares what it needs, policy decides what a run has. */
export const PERMISSIONS = [
  "memory.read",
  "memory.write",
  "files.read",
  "files.write",
  "email.read",
  "email.send",
  "homeassistant.read",
  "homeassistant.control",
  "browser.read",
  "browser.act",
  "system.execute",
] as const;

export type Permission = (typeof PERMISSIONS)[number];
