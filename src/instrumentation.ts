import type { Instrumentation } from "next";

/**
 * Server-startup hook (Next.js instrumentation).
 *
 * Deliberately empty of scheduled work.
 *
 * This used to schedule the TAG-IT mirror sync in-process: bootstrap ~2 min
 * after boot, incremental every 15 min, full resync nightly. That was cheap to
 * write but it ran the walk inside the 512 MB Render web instance, which under
 * normal traffic already sits at ~95% of its limit (cached corpora + Next.js
 * baseline). The sync's allocations were what pushed it over: every OOM kill
 * between 2026-07-23 and 2026-07-31 landed inside a sync window, four of them
 * within 62 seconds of a scheduled tick, and the nightly full walk alone pulls
 * 293 MB of JSON for scope 1.
 *
 * The schedule now lives in scripts/xhostd-sync-scheduler.ts, which runs
 * scripts/rulings-mirror-sync.ts as a separate child process with its own heap
 * (launch.sh starts it) — the same move ca-sync made for the
 * conditional-arrangements CSV.
 *
 * POST /api/rulings/sync still triggers a sync in this process for a deliberate
 * admin-initiated run; keep using the workflow for anything routine.
 *
 * The only thing done here is starting Sentry (M14), and only when SENTRY_DSN
 * is set. Without it the SDK is never imported, so it adds nothing to the
 * heap of a process that has run out of memory before.
 */
export async function register() {
  if (!process.env.SENTRY_DSN) return;
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("../sentry.server.config");
  }
  if (process.env.NEXT_RUNTIME === "edge") {
    await import("../sentry.edge.config");
  }
}

// Errors thrown while rendering a page or running a route handler / server
// action. Same guard: a dynamic import, so the SDK is loaded only with a DSN.
export const onRequestError: Instrumentation.onRequestError = async (...args) => {
  if (!process.env.SENTRY_DSN) return;
  const Sentry = await import("@sentry/nextjs");
  Sentry.captureRequestError(...args);
};
