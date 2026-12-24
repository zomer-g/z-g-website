/**
 * The site's Content-Security-Policy, in one place.
 *
 * Two copies of it are sent:
 *  - src/proxy.ts sends `buildCsp(nonce)` on every request the proxy sees
 *    (all pages). Script is allowed by a per-request nonce plus
 *    'strict-dynamic', so an injected inline <script> no longer runs: this
 *    replaced `'unsafe-inline'` in script-src (finding N18).
 *  - next.config.ts sends `buildCsp()` (no nonce) as the fallback for paths
 *    the proxy's matcher skips (/api/mcp, /.well-known, static files). None of
 *    those serve HTML with script, so no script-src exception is needed there.
 *
 * Every directive other than script-src is unchanged from the policy that
 * lived in next.config.ts before. To revert N18, put `'unsafe-inline'` back in
 * script-src here and drop the nonce/'strict-dynamic' — see the commit that
 * introduced this file.
 */

/**
 * `https://o123.ingest.sentry.io` from a DSN like
 * `https://key@o123.ingest.sentry.io/456`, or null when unset or malformed.
 * Kept here (not in the Sentry config) so the CSP only opens connect-src to
 * Sentry when a DSN is actually configured.
 */
export function sentryIngestOrigin(dsn: string | undefined): string | null {
  if (!dsn) return null;
  try {
    const url = new URL(dsn);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function buildCsp(nonce?: string): string {
  const isProd = process.env.NODE_ENV === "production";
  const sentry = sentryIngestOrigin(process.env.NEXT_PUBLIC_SENTRY_DSN);

  const scriptSrc = [
    "'self'",
    ...(nonce ? [`'nonce-${nonce}'`, "'strict-dynamic'"] : []),
    // No 'unsafe-eval' in production: nothing here calls eval, and the
    // directive would let injected strings become code. `next dev` needs it
    // for React Refresh, so development keeps it.
    ...(isProd ? [] : ["'unsafe-eval'"]),
    // Ignored by browsers that understand 'strict-dynamic' (the nonce'd
    // gtag loader is trusted, and what it loads inherits that trust); kept
    // as the allowlist for older ones.
    "https://www.googletagmanager.com",
    "https://www.google-analytics.com",
  ];

  return [
    "default-src 'self'",
    `script-src ${scriptSrc.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https: blob:",
    "font-src 'self' data:",
    `connect-src 'self' https://www.google-analytics.com https://he.wikisource.org${sentry ? ` ${sentry}` : ""}`,
    // YouTube's no-cookie player, for recordings embedded in /media cards;
    // "מפה לעם" maps embedded in articles (omapEmbed node, src/lib/omap.ts).
    // Cloudflare Turnstile, the check in src/lib/file-guard.ts, when it has a key.
    `frame-src 'self' https://www.youtube-nocookie.com https://omap.org.il${process.env.TURNSTILE_SITE_KEY ? " https://challenges.cloudflare.com" : ""}`,
    "frame-ancestors 'self'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}
