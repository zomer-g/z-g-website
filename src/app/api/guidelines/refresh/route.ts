import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import {
  clearCache,
  runSingleFlight,
  setCached,
  UNFILTERED_KEY,
} from "@/lib/guidelines-cache";
import { fetchAllUpstreamGuidelines, stripUrls } from "@/lib/guidelines-upstream";
import { getPageContent } from "@/lib/content";
import type { GuidelinesPageContent } from "@/types/content";
import type { Guideline } from "@/types/guideline";

const DEFAULT_TTL_MINUTES = 60;

async function readTtlMs(): Promise<number> {
  try {
    const content = await getPageContent<GuidelinesPageContent>("guidelines");
    const raw = Number(content?.cacheTtlMinutes);
    if (!Number.isFinite(raw)) return DEFAULT_TTL_MINUTES * 60_000;
    return Math.max(1, Math.min(1440, raw)) * 60_000;
  } catch {
    return DEFAULT_TTL_MINUTES * 60_000;
  }
}

// POST re-fetches the full upstream list and, once that succeeds, replaces
// the in-memory cache, so the next visitor (and the sources/counts panel) see
// fresh numbers without the lazy-fill latency. Optional ?source=<label>
// scopes the count we report back, but the actual fetch is unfiltered —
// upstream always returns the full corpus and we cache it once.
export async function POST(req: NextRequest) {
  const session = await auth();
  if (session?.user?.role !== "ADMIN") {
    return NextResponse.json({ error: "נדרשת הזדהות" }, { status: 401 });
  }

  const sourceParam = req.nextUrl.searchParams.get("source")?.trim() || null;

  // The crawl runs through the same single-flight as the public routes, so a
  // refresh during a visitor-triggered warm-up joins that crawl instead of
  // holding a second full corpus in memory. The fetcher never rejects: other
  // callers may join this promise without awaiting it.
  const items = await runSingleFlight(UNFILTERED_KEY, async (): Promise<Guideline[] | null> => {
    try {
      const raw = await fetchAllUpstreamGuidelines();
      return raw === null ? null : stripUrls(raw);
    } catch (err) {
      console.error("guidelines refresh error:", err);
      return null;
    }
  });
  if (items === null) {
    // Nothing was cleared: the site keeps serving the previous cache.
    return NextResponse.json(
      { cleared: 0, error: "Upstream fetch failed" },
      { status: 502 },
    );
  }

  // Clear only now that a fresh corpus is in hand.
  const ttlMs = await readTtlMs();
  const cleared = clearCache();
  setCached(UNFILTERED_KEY, items, ttlMs);
  const imported = items.length;
  const sourceCount: number | null = sourceParam
    ? items.filter((it) => it.source_label === sourceParam).length
    : null;

  const message = sourceParam
    ? `יובאו ${sourceCount ?? 0} מסמכים מ-"${sourceParam}" (סך הכל ${imported} במאגר).`
    : `יובאו ${imported} מסמכים מהמערכת המקורית.`;

  return NextResponse.json({
    cleared,
    imported,
    sourceCount,
    source: sourceParam,
    message,
  });
}
