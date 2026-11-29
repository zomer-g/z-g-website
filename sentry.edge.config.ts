/**
 * Sentry for the edge runtime (M14). Nothing here runs on the edge today (the
 * proxy uses the Node.js runtime in Next 16); this exists so an edge route
 * added later is covered. Loaded only when SENTRY_DSN is set.
 */
import * as Sentry from "@sentry/nextjs";
import { sharedOptions } from "./sentry.shared";

Sentry.init({
  ...sharedOptions,
  dsn: process.env.SENTRY_DSN,
});
