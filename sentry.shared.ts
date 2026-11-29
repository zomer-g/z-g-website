/**
 * Sentry options shared by the server, edge and browser configs (M14).
 *
 * Errors only: no tracing (tracesSampleRate is left unset, which turns the
 * tracing pipeline off entirely rather than sampling 0% of it) and no session
 * replay, to keep memory on the 256MB heap and the data sent small.
 *
 * Privacy: nothing identifying leaves the site. dataCollection (v11's
 * replacement for sendDefaultPii) is all off, and as a second layer
 * scrubEvent strips request bodies, cookies, the Authorization header and
 * query strings, and blanks out email addresses in any message.
 */
import type { BrowserOptions, ErrorEvent, Breadcrumb } from "@sentry/nextjs";

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function redactEmails(text: string | undefined): string | undefined {
  return typeof text === "string" ? text.replace(EMAIL_RE, "[email]") : text;
}

function stripQuery(url: string | undefined): string | undefined {
  if (typeof url !== "string") return url;
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

export function scrubEvent(event: ErrorEvent): ErrorEvent {
  if (event.request) {
    const req = event.request;
    delete req.data;
    delete req.cookies;
    delete req.query_string;
    req.url = stripQuery(req.url);
    if (req.headers) {
      for (const key of Object.keys(req.headers)) {
        const k = key.toLowerCase();
        if (k === "cookie" || k === "authorization" || k === "set-cookie" || k === "x-nonce") {
          delete req.headers[key];
        } else if (k === "referer" || k === "referrer") {
          req.headers[key] = stripQuery(req.headers[key]) ?? "";
        }
      }
    }
  }
  delete event.user;
  event.message = redactEmails(event.message);
  if (event.logentry) {
    event.logentry.message = redactEmails(event.logentry.message);
  }
  for (const ex of event.exception?.values ?? []) {
    ex.value = redactEmails(ex.value);
  }
  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.map(scrubBreadcrumb);
  }
  return event;
}

export function scrubBreadcrumb(crumb: Breadcrumb): Breadcrumb {
  crumb.message = redactEmails(crumb.message);
  if (crumb.data) {
    for (const key of ["url", "from", "to"]) {
      if (typeof crumb.data[key] === "string") {
        crumb.data[key] = redactEmails(stripQuery(crumb.data[key]));
      }
    }
  }
  return crumb;
}

/** Options common to every runtime; each config adds only its DSN. */
export const sharedOptions = {
  // SDK v11 replaced `sendDefaultPii` with `dataCollection`, whose defaults
  // collect user info, cookies, headers, query strings, bodies and local
  // variable values. This is the `sendDefaultPii: false` equivalent, and a
  // bit stricter: everything that could carry a reader's data is off.
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false,
    graphQL: { document: false, variables: false },
    genAI: { inputs: false, outputs: false },
    mcp: { inputs: false, outputs: false },
  },
  environment: process.env.NODE_ENV,
  beforeSend: (event: ErrorEvent) => scrubEvent(event),
  beforeBreadcrumb: (crumb: Breadcrumb) => scrubBreadcrumb(crumb),
} satisfies Partial<BrowserOptions>;
