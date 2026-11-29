"use client";

import { useEffect } from "react";

// Last resort, when the root layout itself fails. It replaces the whole
// document, so it brings its own <html>/<body> and inline styles (the site's
// CSS may not have loaded).
export default function GlobalError({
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
    <html lang="he" dir="rtl">
      <body
        style={{
          fontFamily: "system-ui, sans-serif",
          margin: 0,
          padding: "4rem 1rem",
          textAlign: "center",
          color: "#1f2937",
        }}
      >
        <h1 style={{ fontSize: "1.5rem" }}>משהו השתבש</h1>
        <p>לא הצלחנו להציג את האתר כרגע. אפשר לנסות שוב בעוד רגע.</p>
        <p>
          <button
            type="button"
            onClick={() => reset()}
            style={{ padding: "0.5rem 1rem", fontSize: "1rem", cursor: "pointer" }}
          >
            לנסות שוב
          </button>{" "}
          {/* A full reload on purpose: the app shell is what just failed. */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a href="/">לדף הבית</a>
        </p>
        {error.digest && (
          <p dir="ltr" style={{ fontFamily: "monospace", fontSize: "0.75rem", color: "#6b7280" }}>
            {error.digest}
          </p>
        )}
      </body>
    </html>
  );
}
