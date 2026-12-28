/** Shared by the server guard (data-guard.ts) and the browser (human-fetch.ts). */
export const HUMAN_CHECK_HEADER = "X-Human-Check";
export const HUMAN_CHECK_PATH = "/api/human-check";
/** Where the check form lands once passed; the overlay closes on seeing it. */
export const HUMAN_CHECK_DONE_PATH = "/api/human-check/done";
