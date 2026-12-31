/**
 * The first OPEN_RESULTS results of a search are open to everyone; the rest
 * need a Google sign-in (xhost-identity.ts). Wrap the GET of every public
 * listing route in withListLimit.
 *
 * For a visitor who has not signed in, the request is rewritten to the start
 * of the list and the answer is cut, so the page never receives more than it
 * may show. The true `total` stays. data-guard.ts still runs inside the
 * handler, for signed-in visitors too.
 *
 * The open read interfaces (/api/mcp/site, /api/v1/content, /api/v1/updates)
 * list the site's own content rather than a database, and use openPart below.
 *
 * LIST_SIGN_IN = off turns this off without a new build.
 */
import { NextRequest, NextResponse } from "next/server";
import { cookieValue } from "@/lib/file-guard";
import { isAdminViewer } from "@/lib/admin-viewer";
import { isSignedInVisitor, XHOST_COOKIE } from "@/lib/xhost-identity";
import { OPEN_RESULTS, SIGN_IN_HEADER } from "@/lib/sign-in-limit";

/** The result arrays of the listing routes, and the arrays parallel to them. */
const RESULT_KEYS = ["rulings", "cases", "items", "records", "snippets", "scores", "relevance"];

export async function maySeeAllResults(req: { headers: Headers }): Promise<boolean> {
  if ((process.env.LIST_SIGN_IN ?? "").toLowerCase() === "off") return true;
  const token = cookieValue(req, XHOST_COOKIE);
  return (await isSignedInVisitor(token)) || (await isAdminViewer());
}

/** Cuts a listing body to the open results. @returns whether results were held back. */
export function cutToOpenResults(body: Record<string, unknown>): boolean {
  for (const key of RESULT_KEYS) {
    const list = body[key];
    if (Array.isArray(list)) body[key] = list.slice(0, OPEN_RESULTS);
  }
  return Number(body.total) > OPEN_RESULTS;
}

/** The part of a list the caller may see, how many there are, and whether some were held back. */
export function openPart<T>(list: T[], seeAll: boolean): { items: T[]; total: number; more: boolean } {
  const items = seeAll ? list : list.slice(0, OPEN_RESULTS);
  return { items, total: list.length, more: items.length < list.length };
}

/** The same search, from its start. */
export function openRequest(req: NextRequest): NextRequest {
  const url = new URL(req.url);
  url.searchParams.delete("skip");
  url.searchParams.delete("page");
  const limit = Number(url.searchParams.get("limit"));
  url.searchParams.set("limit", String(limit >= 1 && limit < OPEN_RESULTS ? Math.floor(limit) : OPEN_RESULTS));
  return new NextRequest(url, { headers: req.headers, signal: req.signal });
}

export function withListLimit(
  handler: (req: NextRequest) => Promise<Response>,
  maySeeAll: (req: NextRequest) => Promise<boolean> = maySeeAllResults,
) {
  return async function GET(req: NextRequest): Promise<Response> {
    const full = await maySeeAll(req);
    const res = await handler(full ? req : openRequest(req));
    if (res.status !== 200) return res;
    const body = (await res.clone().json()) as Record<string, unknown>;
    // Not a listing: the filter settings of /api/rulings?meta=1.
    if (typeof body.total !== "number") return res;
    const heldBack = !full && cutToOpenResults(body);
    const headers = new Headers(res.headers);
    headers.delete("Content-Length");
    // The answer depends on who asks, so no shared or browser copy.
    headers.set("Cache-Control", "private, no-store");
    headers.set(SIGN_IN_HEADER, heldBack ? "more" : "none");
    return NextResponse.json(body, { headers });
  };
}
