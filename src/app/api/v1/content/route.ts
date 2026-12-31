import { NextRequest, NextResponse } from "next/server";
import { CONTENT_TYPES, getContent, listContent, searchContent } from "@/lib/site-content-mcp";
import { getClientIp, humanPaceLimit } from "@/lib/rate-limit";
import { maySeeAllResults, openPart } from "@/lib/list-limit";

/**
 * Public, read-only REST view of everything published on the site — the same
 * data the /api/mcp/site MCP server serves, for clients that speak plain HTTP.
 * Only published content is ever returned (the loader filters drafts out).
 *
 *   GET /api/v1/content                      — index of all items
 *   GET /api/v1/content?type=blog            — one content type
 *   GET /api/v1/content?category=<tag>       — by category / tag
 *   GET /api/v1/content?q=<query>&limit=10   — full-text search
 *   GET /api/v1/content?id=blog:<slug>       — one item in full, as Markdown
 *
 * A list or a search gives at most 10 items without a sign-in, as on the
 * site's own pages (list-limit.ts): `total` is the full number and `more`
 * says that items were held back.
 */

export const dynamic = "force-dynamic";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Cache-Control": "public, max-age=60",
};

// Depends on who asks, so no shared copy.
const LIST_HEADERS = { ...CORS, "Cache-Control": "private, no-store" };

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export async function GET(req: NextRequest) {
  // The same human-pace budget as the MCP server's tool calls (rate-limit.ts).
  const limited = humanPaceLimit(getClientIp(req));
  if (limited) {
    for (const [k, v] of Object.entries(CORS)) limited.headers.set(k, v);
    limited.headers.set("Cache-Control", "no-store");
    return limited;
  }

  const sp = req.nextUrl.searchParams;
  const param = (k: string) => sp.get(k)?.trim().slice(0, 300) || undefined;
  const type = param("type");
  if (type && !(type in CONTENT_TYPES)) {
    return NextResponse.json(
      { error: `unknown type; one of: ${Object.keys(CONTENT_TYPES).join(", ")}` },
      { status: 400, headers: CORS },
    );
  }

  try {
    const id = param("id");
    if (id) {
      const item = await getContent(id, type);
      if (!item) return NextResponse.json({ error: "not found" }, { status: 404, headers: CORS });
      return NextResponse.json(item, { headers: CORS });
    }

    const seeAll = await maySeeAllResults(req);
    const q = param("q");
    if (q) {
      const limit = Math.min(25, Math.max(1, Number(sp.get("limit")) || 10));
      const { items, total, more } = openPart(await searchContent(q, { type }), seeAll);
      const results = items.slice(0, limit);
      return NextResponse.json({ query: q, count: results.length, total, more, results }, { headers: LIST_HEADERS });
    }

    const { items, total, more } = openPart(await listContent(type, param("category")), seeAll);
    return NextResponse.json(
      { types: CONTENT_TYPES, count: items.length, total, more, items },
      { headers: LIST_HEADERS },
    );
  } catch (err) {
    console.error("GET /api/v1/content error:", err);
    return NextResponse.json({ error: "server error" }, { status: 500, headers: CORS });
  }
}
