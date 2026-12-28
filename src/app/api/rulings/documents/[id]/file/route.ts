import { NextRequest, NextResponse } from "next/server";
import { upstreamFileResponse } from "@/lib/upstream-file";
import { rateLimit, getClientIp } from "@/lib/rate-limit";
import { guardFile } from "@/lib/file-guard";
import { checkFileScope } from "@/lib/tagit-file-scopes";
import { isAdminViewer } from "@/lib/admin-viewer";
import { fetchMmmById } from "@/lib/mmm-upstream";

const UPSTREAM_BASE = process.env.TAGIT_API_URL || "https://tag-it.biz";

function getApiKey() {
  return process.env.RULINGS_API_KEY || process.env.CLASS_ACTION_API_KEY;
}

/**
 * TAG-IT answers 410 for the Knesset Research Center documents: it indexed the
 * text and kept no file. Their original is on the Knesset's server, so stream
 * it from there (the viewer on /mmm/[id] can only frame our own origin). If
 * that server does not answer ours, send the visitor to it.
 */
async function knessetOriginal(id: number, download: boolean): Promise<Response | null> {
  const url = (await fetchMmmById(id).catch(() => null))?.source_url;
  if (!url) return null;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 15_000);
  try {
    const res = await fetch(url, {
      headers: { "Accept-Encoding": "identity" },
      cache: "no-store",
      redirect: "error",
      signal: abort.signal,
    });
    if (res.ok && res.body) {
      return await upstreamFileResponse(res, { download, fallbackName: `${id}.pdf` });
    }
    await res.body?.cancel();
    console.error(`Rulings PDF proxy: Knesset server ${res.status} for ${id}`);
  } catch (err) {
    console.error(`Rulings PDF proxy: Knesset server failed for ${id}:`, err);
  } finally {
    clearTimeout(timer);
  }
  return NextResponse.redirect(url, { status: 302, headers: { "Cache-Control": "no-store" } });
}

/**
 * Proxy a rulings PDF through our server so public visitors can view it
 * without TAG-IT session auth. Mirrors the class-actions file proxy pattern:
 * server attaches the X-API-Key, streams the upstream response back, and
 * forces inline Content-Disposition for real PDFs (see src/lib/upstream-file.ts).
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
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

  // Only documents from scopes the site shows (TAGIT_FILE_SCOPES). The
  // session is read only when the check did not pass, so the common case
  // costs no auth lookup; an admin may open any document.
  const verdict = await checkFileScope(id);
  if (verdict !== "allowed" && !(await isAdminViewer())) {
    return verdict === "unavailable"
      ? NextResponse.json({ error: "Temporarily unavailable" }, { status: 503 })
      : NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  try {
    const url = `${UPSTREAM_BASE}/api/public/rulings/documents/${id}/file`;
    // 30s for the response headers only: the body is streamed to the client,
    // so the timer is cleared once fetch resolves and a slow-but-progressing
    // PDF is never cut off.
    const headersAbort = new AbortController();
    const headersTimer = setTimeout(() => headersAbort.abort(), 30_000);
    let upstream: Response;
    try {
      upstream = await fetch(url, {
        headers: { "X-API-Key": apiKey },
        cache: "no-store",
        signal: headersAbort.signal,
      });
    } finally {
      clearTimeout(headersTimer);
    }

    const download = req.nextUrl.searchParams.get("download") === "1";
    if (upstream.status === 410) {
      const original = await knessetOriginal(id, download);
      if (original) {
        await upstream.body?.cancel();
        return original;
      }
    }

    if (!upstream.ok || !upstream.body) {
      // The upstream error body stays in our logs, not in a public response.
      const detail = await upstream.text().catch(() => "");
      console.error(`Rulings PDF proxy: upstream ${upstream.status} for ${id}:`, detail.slice(0, 200));
      return NextResponse.json(
        { error: "PDF unavailable", upstreamStatus: upstream.status },
        { status: upstream.status === 401 ? 502 : upstream.status },
      );
    }

    return await upstreamFileResponse(upstream, {
      download,
      fallbackName: `${id}.pdf`,
    });
  } catch (err) {
    console.error("Rulings PDF proxy error:", err);
    return NextResponse.json({ error: "Upstream fetch failed" }, { status: 502 });
  }
}
