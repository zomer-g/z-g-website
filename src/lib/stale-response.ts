import { NextResponse, type NextRequest } from "next/server";

/**
 * Stale-if-error for JSON GET routes that proxy TAG-IT page by page and have
 * no local mirror (comptroller reports, mmm). Each successful 200 body is kept
 * per query string; when TAG-IT fails (502/503/504) the last good body for the
 * same query is served instead of an error page. Bounded LRU so memory stays
 * small: these are single result pages, not whole corpora.
 */
const MAX_ENTRIES = 100;
const MAX_BODY_CHARS = 2_000_000;

type Entry = { body: string; ts: number };
const stores = new Map<string, Map<string, Entry>>();

function storeFor(name: string) {
  let s = stores.get(name);
  if (!s) {
    s = new Map();
    stores.set(name, s);
  }
  return s;
}

export function withStaleOnError(
  name: string,
  handler: (req: NextRequest) => Promise<Response>,
) {
  return async function GET(req: NextRequest): Promise<Response> {
    const store = storeFor(name);
    const key = [...req.nextUrl.searchParams.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("&");

    let res: Response;
    try {
      res = await handler(req);
    } catch (err) {
      console.error(`${name}: handler threw`, err);
      res = NextResponse.json({ error: "Upstream fetch failed" }, { status: 502 });
    }

    if (res.status === 200) {
      try {
        const body = await res.clone().text();
        if (body.length <= MAX_BODY_CHARS) {
          store.delete(key);
          store.set(key, { body, ts: Date.now() });
          while (store.size > MAX_ENTRIES) {
            const oldest = store.keys().next().value;
            if (oldest === undefined) break;
            store.delete(oldest);
          }
        }
      } catch {
        // Caching is best effort; never fail a good response over it.
      }
      return res;
    }

    if (res.status >= 502 && res.status <= 504) {
      const hit = store.get(key);
      if (hit) {
        console.warn(
          `${name}: upstream ${res.status}, serving copy from ${Math.round((Date.now() - hit.ts) / 1000)}s ago`,
        );
        return new Response(hit.body, {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "private, no-store",
            "X-Served-Stale": "1",
          },
        });
      }
    }
    return res;
  };
}
