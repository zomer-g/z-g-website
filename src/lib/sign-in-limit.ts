/** Shared by the server limit (list-limit.ts) and the browser (human-fetch.ts, sign-in-notice.tsx). */

/** How many results a visitor who has not signed in may see in one search. */
export const OPEN_RESULTS = 10;
/** Set on every listing response: "more" when results were held back, otherwise "none". */
export const SIGN_IN_HEADER = "X-Sign-In";
export const SIGN_IN_PATH = "/xhost-auth/login";
