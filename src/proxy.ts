import { auth } from "@/lib/auth";
import { NextResponse } from "next/server";
import { isCanonicalHost } from "@/lib/site";
import { getPrivateFiles, uploadNameFromPath } from "@/lib/private-files";
import { buildCsp } from "@/lib/csp";
import { checkRequest, guardConfig, isGuardedPath } from "@/lib/bot-guard";
import { getClientIp } from "@/lib/rate-limit";

// N18: a fresh nonce per request for the page CSP. Next.js reads it back from
// the request's Content-Security-Policy header and puts it on its own inline
// and framework scripts; layout.tsx reads x-nonce for the GTM tags.
// Upload and image responses keep plain NextResponse.next(): their own CSP
// (the SVG sandbox in next.config.ts) must not be replaced by the page policy.
// The MCP OAuth callback sets its own CSP; it is outside the matcher, and the
// check below keeps it that way if the matcher ever changes.
function nextWithNonce(req: Request, pathname: string): NextResponse {
  if (pathname.startsWith("/api/mcp/foi-guide/oauth/callback")) return NextResponse.next();
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const csp = buildCsp(nonce);
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  const res = NextResponse.next({ request: { headers: requestHeaders } });
  res.headers.set("Content-Security-Policy", csp);
  return res;
}

export default auth(async (req) => {
  const { pathname } = req.nextUrl;

  // Render serves this app on its own subdomain as well as on the custom
  // domain, and that copy answered 200 with `robots: index, follow` — a
  // complete, indexable duplicate of the site competing with it for its own
  // terms. Redirecting would be cleaner for humans, but Render's health
  // checks reach the service on exactly that hostname, so the copy is left
  // reachable and told not to be indexed instead.
  const host = req.headers.get("host");

  // The bare domain is served by this app directly on xhostd. Render answered
  // it with its own 301 to www before the request ever reached Next, so the
  // redirect has to live here now or the apex becomes a second copy of the site.
  if (host?.toLowerCase().split(":")[0] === "z-g.co.il") {
    const url = new URL(req.nextUrl.pathname + req.nextUrl.search, "https://www.z-g.co.il");
    return NextResponse.redirect(url, 301);
  }

  // Crawlers copying the rulings corpus (see bot-guard.ts). Pages on the
  // public host only: the platform's health checks reach the app on its own
  // hostname and must never be refused.
  if (host?.toLowerCase().split(":")[0] === "www.z-g.co.il" && isGuardedPath(pathname)) {
    const verdict = checkRequest(
      {
        ip: getClientIp(req),
        userAgent: req.headers.get("user-agent"),
        isAdmin: req.auth?.user?.role === "ADMIN",
      },
      guardConfig(),
    );
    if (verdict.action === "block") {
      return new NextResponse(
        verdict.status === 429 ? "Too many requests" : "Forbidden",
        {
          status: verdict.status,
          headers: {
            "Cache-Control": "no-store",
            "Content-Type": "text/plain; charset=utf-8",
            ...(verdict.status === 429 ? { "Retry-After": "3600" } : {}),
          },
        },
      );
    }
  }

  // Files an admin marked non-public (/admin/files) answer 404 to everyone
  // else, on every host. Checked here rather than in the /uploads route
  // because seed files are served statically and never reach that route.
  // Upload paths return here and skip the lowercase redirect below: file
  // names are case-sensitive.
  // The image optimizer reads local files without passing through here, so
  // its own URL is checked for the file it is about to serve.
  if (pathname === "/_next/image") {
    const target = uploadNameFromPath(req.nextUrl.searchParams.get("url") ?? "");
    if (target && req.auth?.user?.role !== "ADMIN" && (await getPrivateFiles()).has(target)) {
      return new NextResponse("Not found", {
        status: 404,
        headers: { "Cache-Control": "no-store" },
      });
    }
    return NextResponse.next();
  }

  const uploadName = uploadNameFromPath(pathname);
  if (uploadName) {
    if (req.auth?.user?.role !== "ADMIN" && (await getPrivateFiles()).has(uploadName)) {
      return new NextResponse("Not found", {
        status: 404,
        headers: { "Cache-Control": "no-store" },
      });
    }
    const res = NextResponse.next();
    if (!isCanonicalHost(host)) res.headers.set("X-Robots-Tag", "noindex, nofollow");
    return res;
  }

  if (!isCanonicalHost(host)) {
    const res = nextWithNonce(req, pathname);
    res.headers.set("X-Robots-Tag", "noindex, nofollow");
    return res;
  }

  // Redirect uppercase paths to lowercase (old site compat)
  if (
    pathname !== pathname.toLowerCase() &&
    !pathname.startsWith("/api") &&
    !pathname.startsWith("/_next") &&
    !pathname.startsWith("/admin")
  ) {
    const url = req.nextUrl.clone();
    url.pathname = pathname.toLowerCase();
    return NextResponse.redirect(url, 301);
  }

  // Only protect /admin routes (except /admin/login)
  const isAdminRoute =
    pathname.startsWith("/admin") && !pathname.startsWith("/admin/login");

  if (isAdminRoute && !req.auth) {
    const loginUrl = new URL("/admin/login", req.url);
    loginUrl.searchParams.set("callbackUrl", pathname);
    return NextResponse.redirect(loginUrl);
  }

  return nextWithNonce(req, pathname);
});

export const config = {
  matcher: [
    "/admin/:path*",
    // Every uploaded file, images included — the catch-all below skips
    // image extensions, and hidden files must be checked whatever their type.
    "/uploads/:path*",
    "/seed-uploads/:path*",
    // Spellings of those paths the two lines above miss: percent-encoded
    // (`/%75ploads/x.png`, `/uploads%2fx.png`), dot segments, or "uploads"
    // anywhere in the path. The catch-all below skips image extensions, so
    // without these an encoded image path never reached the private check.
    "/(.*%.*)",
    "/(.*[uU][pP][lL][oO][aA][dD][sS].*)",
    "/_next/image",
    // Exclude /api/mcp/* and /.well-known/* from middleware entirely.
    // The MCP server does its own Bearer auth check; running the NextAuth
    // auth() wrapper on every JSON-RPC POST adds latency, may interfere
    // with header forwarding, and shows up in production as the MCP route
    // handler never being invoked (no [mcp/foi-guide] logs despite live
    // traffic). well-known metadata endpoints are also static spec
    // documents — no need to involve session auth.
    //
    // /api/whatsapp and /api/timeline are excluded too. They take chat-export
    // uploads of up to 300MB and check auth themselves, and Next.js hands a
    // route behind a proxy at most 10MB of body (proxyClientMaxBodySize),
    // silently cutting the rest — so a large export arrived as a broken ZIP.
    // Raising that limit instead would buffer the whole upload in the proxy.
    "/((?!_next/static|_next/image|favicon.ico|images|api/mcp|api/whatsapp|api/timeline|\\.well-known|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js)).*)",
  ],
};
