import { NextRequest, NextResponse } from "next/server";
import { upstreamFileResponse } from "@/lib/upstream-file";
import { rateLimit, getClientIp } from "@/lib/rate-limit";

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

  try {
    const upstream = await fetch(`${UPSTREAM}/${id}/file`, {
      headers: { "X-API-Key": apiKey },
      cache: "no-store",
    });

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
