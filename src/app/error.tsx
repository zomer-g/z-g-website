"use client";

import Link from "next/link";
import { useEffect } from "react";

// Shown when a page throws on the server or while rendering in the browser
// (for example, the database is briefly unavailable). Deliberately does not
// use PublicLayout: that layout reads from the DB too, and may be what failed.
export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error(error);
    // M14: report to Sentry. The import is dropped from the bundle when
    // NEXT_PUBLIC_SENTRY_DSN is unset at build time.
    if (process.env.NEXT_PUBLIC_SENTRY_DSN) {
      void import("@sentry/nextjs").then((Sentry) => Sentry.captureException(error));
    }
  }, [error]);

  return (
    <main dir="rtl" className="mx-auto max-w-xl px-4 py-16">
      <div className="rounded-lg border border-border bg-background p-8 text-center shadow-sm">
        <h1 className="text-2xl font-bold text-foreground">משהו השתבש</h1>
        <p className="mt-4 leading-relaxed text-foreground">
          לא הצלחנו להציג את הדף כרגע. זו תקלה זמנית אצלנו, לא אצלך.
        </p>
        <p className="mt-2 text-sm text-muted">אפשר לנסות שוב בעוד רגע.</p>
        <div className="mt-8 flex flex-wrap justify-center gap-3 text-sm">
          <button
            type="button"
            onClick={() => reset()}
            className="rounded-md bg-primary px-4 py-2 font-semibold text-white hover:bg-primary/90"
          >
            לנסות שוב
          </button>
          <Link
            href="/"
            className="rounded-md border border-border px-4 py-2 font-semibold text-primary hover:bg-primary/5"
          >
            לדף הבית
          </Link>
        </div>
        {error.digest && (
          <p dir="ltr" className="mt-6 font-mono text-xs text-muted">
            {error.digest}
          </p>
        )}
      </div>
    </main>
  );
}
