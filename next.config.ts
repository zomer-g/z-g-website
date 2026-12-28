import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs/config";
import { buildCsp } from "./src/lib/csp";

const securityHeaders = [
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-DNS-Prefetch-Control", value: "on" },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=()",
  },
];

// N18: pages get a per-request nonce CSP from src/proxy.ts, which overrides
// this one. This nonce-less copy (same directives, no 'unsafe-inline' in
// script-src) covers what the proxy's matcher skips: /api/mcp, /.well-known,
// static files. See src/lib/csp.ts.
const contentSecurityPolicy = {
    key: "Content-Security-Policy",
    value: buildCsp(),
};

const nextConfig: NextConfig = {
  // No "X-Powered-By: Next.js": it tells a scanner which advisories to try.
  poweredByHeader: false,
  // The deploy build (install.sh) skips Next's own type check: it took 99 s of
  // a build that must finish inside xhostd's 600 s limit, and repeats the
  // `npx tsc --noEmit` run before every push. Local `next build` still checks.
  typescript: { ignoreBuildErrors: process.env.SKIP_BUILD_TYPECHECK === "1" },
  // Next starts a worker per CPU core. On the deploy host that was 11, and the
  // build was killed for memory on 2026-12-28.
  experimental: { cpus: 4 },
  // M14: always inline the browser DSN, as "" when unset. Next leaves an
  // undefined NEXT_PUBLIC_ var as a runtime lookup, which kept the Sentry
  // import in the client bundle; a constant "" lets the bundler drop it.
  env: {
    NEXT_PUBLIC_SENTRY_DSN: process.env.NEXT_PUBLIC_SENTRY_DSN ?? "",
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "z-g.co.il",
      },
      {
        protocol: "https",
        hostname: "*.z-g.co.il",
      },
    ],
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
      // The MCP OAuth consent screen sets its own CSP. Its form POSTs to us
      // and we answer with a 303 to the MCP client (claude.ai…), and Chrome
      // applies form-action to that redirect too — so the site-wide
      // `form-action 'self'` silently swallowed the "אישור" click. Headers
      // here override the route's own, hence the exclusion.
      {
        source: "/((?!api/mcp/foi-guide/oauth/callback).*)",
        headers: [contentSecurityPolicy],
      },
      // SVGs committed under public/ are served statically, past the
      // /uploads route's own header: same sandbox, so one opened directly
      // can't run script on this origin.
      {
        source: "/:dir(uploads|seed-uploads)/:file*.svg",
        headers: [
          {
            key: "Content-Security-Policy",
            value: "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
          },
        ],
      },
      // ── Back/forward cache ──
      //
      // 64 of the 67 public pages are `force-dynamic`, for which Next sends
      // `no-store`. Chrome refuses to put a page with `no-store` into the
      // back/forward cache at all, so every use of the back button was a full
      // round trip and re-hydration rather than an instant restore. Lighthouse
      // reported it as three bf-cache failures, one of them "Actionable".
      //
      // `no-cache` (not `no-store`) keeps the freshness guarantee that
      // force-dynamic exists for: the browser may hold a copy but must
      // revalidate before reusing it, so a reader never sees stale CMS
      // content. `private` keeps it out of any shared or CDN cache.
      //
      // Scoped away from /api and /admin on purpose. API responses set their
      // own caching per route, and admin pages are the one place where a
      // restored-from-memory view could show another session's chrome.
      //
      // The פח המשפט RSS feed is excluded for the same reason as /api: it is
      // a route handler that sets its own caching, and it is not a page, so
      // none of the bf-cache reasoning above applies to it. Without the
      // exclusion this rule overwrote its `s-maxage`, which meant every feed
      // reader's poll — the exact traffic the short shared cache exists to
      // collapse — reached the database.
      {
        source: "/((?!api/|admin/|_next/|pach-hamishpat/feed\\.xml).*)",
        headers: [
          {
            key: "Cache-Control",
            value: "private, no-cache, max-age=0, must-revalidate",
          },
        ],
      },
    ];
  },
};

// M14: Sentry. The wrapper only adds build-time wiring; whether anything is
// reported is decided at runtime by SENTRY_DSN / NEXT_PUBLIC_SENTRY_DSN (see
// sentry.*.config.ts). No source-map upload: there is no auth token, and the
// build must not depend on one or on reaching sentry.io.
export default withSentryConfig(nextConfig, {
  silent: true,
  telemetry: false,
  sourcemaps: { disable: true },
  release: { create: false, finalize: false },
  widenClientFileUpload: false,
  // The manifest is only for naming traces, and it would ship the full route
  // list (admin routes included) to every visitor.
  routeManifestInjection: false,
  suppressOnRouterTransitionStartWarning: true,
  // Errors only: no tracing or replay, so none of their code is shipped or
  // run (memory on the 256MB heap, and less data leaving the site).
  buildTimeInstrumentation: false,
  bundleSizeOptimizations: {
    excludeDebugStatements: true,
    excludeTracing: true,
    excludeReplayShadowDom: true,
    excludeReplayIframe: true,
  },
});
