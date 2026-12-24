import { NextRequest, NextResponse } from "next/server";
import { upstreamFileResponse } from "@/lib/upstream-file";
import { rateLimit, getClientIp } from "@/lib/rate-limit";
import { guardFile } from "@/lib/file-guard";

const UPSTREAM = "https://tag-it.biz/api/public/over-guidelines/documents";

function getApiKey(): string | undefined {
  return process.env.GUIDELINES_API_KEY || process.env.CLASS_ACTION_API_KEY;
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const apiKey = getApiKey();
  if (!apiKey) {
    return NextResponse.json({ error: "API not configured" }, { status: 503 });
  }

  // Shared across the three TAG-IT file proxies: a visitor opens a few PDFs a
  // minute, a scraper walking id=1..N opens hundreds.
  const limited = rateLimit(`tagit-file:${getClientIp(req)}`, { limit: 30, windowMs: 60_000 });
  if (limited) return limited;

  const { id: idStr } = await params;
  const id = Number(idStr);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ error: "Invalid id" }, { status: 400 });
  }

  // Bulk download spread over many addresses: see src/lib/file-guard.ts.
  const guarded = await guardFile(req);
  if (guarded) return guarded;

  try {
    // 30s for the response headers only: the body is streamed to the client,
    // so the timer is cleared once fetch resolves and a slow-but-progressing
    // PDF is never cut off.
    const headersAbort = new AbortController();
    const headersTimer = setTimeout(() => headersAbort.abort(), 30_000);
    let upstream: Response;
    try {
      upstream = await fetch(`${UPSTREAM}/${id}/file`, {
        headers: { "X-API-Key": apiKey },
        cache: "no-store",
        signal: headersAbort.signal,
      });
    } finally {
      clearTimeout(headersTimer);
    }

    if (!upstream.ok || !upstream.body) {
      return NextResponse.json(
        { error: "PDF unavailable" },
        { status: upstream.status === 401 ? 502 : upstream.status }
      );
    }

    return await upstreamFileResponse(upstream);
  } catch (err) {
    console.error("guidelines PDF proxy error:", err);
    return NextResponse.json({ error: "Upstream fetch failed" }, { status: 502 });
  }
}
