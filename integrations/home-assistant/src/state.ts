import { z } from "zod";
import { cleanText } from "./sanitize.js";

export const MAX_STATE_CHARS = 64;
export const MAX_FRIENDLY_NAME_CHARS = 60;
const MAX_ATTRIBUTE_CHARS = 32;

/** What the model sees of an entity. A closed shape: the full attribute bag never leaves here. */
export interface HaEntityView {
  readonly entityId: string;
  readonly state: string;
  readonly unit?: string;
  readonly deviceClass?: string;
  /** Untrusted display text from Home Assistant: sanitized and capped, never an instruction. */
  readonly friendlyName?: string;
}

const rawStateSchema = z.looseObject({
  entity_id: z.string().max(128),
  state: z.union([z.string(), z.number(), z.boolean()]).transform(String),
  attributes: z.looseObject({}).optional(),
});

/** Picks the closed attribute set out of a raw Home Assistant state object. */
export function shapeState(raw: unknown): HaEntityView | undefined {
  const parsed = rawStateSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const attributes: Record<string, unknown> = parsed.data.attributes ?? {};
  const unit = cleanText(attributes["unit_of_measurement"], MAX_ATTRIBUTE_CHARS);
  const deviceClass = cleanText(attributes["device_class"], MAX_ATTRIBUTE_CHARS);
  const friendlyName = cleanText(attributes["friendly_name"], MAX_FRIENDLY_NAME_CHARS);
  return {
    entityId: parsed.data.entity_id,
    state: cleanText(parsed.data.state, MAX_STATE_CHARS),
    ...(unit === "" ? {} : { unit }),
    ...(deviceClass === "" ? {} : { deviceClass }),
    ...(friendlyName === "" ? {} : { friendlyName }),
  };
}
