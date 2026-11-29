/**
 * Sentry for the Node.js server (M14). Loaded by src/instrumentation.ts only
 * when SENTRY_DSN is set; without it this file is never imported, so the SDK
 * costs nothing at runtime.
 */
import * as Sentry from "@sentry/nextjs";
import { sharedOptions } from "./sentry.shared";

Sentry.init({
  ...sharedOptions,
  dsn: process.env.SENTRY_DSN,
});
