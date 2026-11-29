/**
 * Sentry in the browser (M14).
 *
 * NEXT_PUBLIC_SENTRY_DSN is inlined at build time. When it is unset the
 * condition below is a constant `false` and the bundler drops the import, so
 * no Sentry code ships to readers at all. Setting it therefore needs a rebuild,
 * not just a restart.
 *
 * The SDK loads asynchronously, after the page's own code, so an error thrown
 * in the first moments of a page load may be missed. That is the price of not
 * putting the SDK on the critical path of every page.
 *
 * No `onRouterTransitionStart` export: it only feeds tracing, which is off.
 */
if (process.env.NEXT_PUBLIC_SENTRY_DSN) {
  void Promise.all([import("@sentry/nextjs"), import("../sentry.shared")]).then(
    ([Sentry, { sharedOptions }]) => {
      Sentry.init({
        ...sharedOptions,
        dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
        // Errors only. BrowserSession would send a "session" to Sentry on
        // every page view; replay is not a default and is not added.
        integrations: (defaults) => defaults.filter((i) => i.name !== "BrowserSession"),
      });
    },
  );
}

export {};
