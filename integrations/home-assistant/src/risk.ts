import type { RiskLevel } from "@anton/domain";

/** The tool whose risk depends on the entity domain. */
export const HOME_ASSISTANT_CALL_SERVICE_TOOL_ID = "homeassistant.call_service";

/**
 * Risk of controlling an entity, by the domain part of its id (`light` in `light.kitchen`). The
 * table is closed and lives in code: neither the model, the user's policy file nor Home Assistant
 * can change it. A domain that is not listed is HIGH, and so is a cover (a garage door and a
 * blind share the domain), a lock, an alarm, a camera, a siren, a valve and a vacuum.
 */
export const HOME_ASSISTANT_DOMAIN_RISK: Readonly<Record<string, RiskLevel>> = Object.freeze({
  light: "medium",
  switch: "medium",
  // A scene can set anything, a lock included: high.
  scene: "high",
  media_player: "medium",
  climate: "medium",
  fan: "medium",
  humidifier: "medium",
  input_boolean: "medium",
  input_number: "medium",
  input_select: "medium",
  number: "medium",
  select: "medium",
  lock: "high",
  cover: "high",
  alarm_control_panel: "high",
  camera: "high",
  siren: "high",
  valve: "high",
  water_heater: "high",
  vacuum: "high",
  script: "high",
  automation: "high",
  button: "high",
  remote: "high",
});

/** Anything the table does not list. */
export const HOME_ASSISTANT_UNKNOWN_DOMAIN_RISK: RiskLevel = "high";
