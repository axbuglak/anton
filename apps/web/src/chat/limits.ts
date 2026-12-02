/** Only the newest messages are rendered, so a very long conversation cannot freeze the page. */
export const MAX_RENDERED_MESSAGES = 500;

/** Page size for loading history (the server maximum). */
export const HISTORY_PAGE_LIMIT = 200;

/** Upper bound on history pages followed, so a misbehaving cursor chain ends. */
export const MAX_HISTORY_PAGES = 50;

/** Distance from the bottom, in pixels, that still counts as "reading the latest message". */
export const NEAR_BOTTOM_PX = 80;
