import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { readJsonBody } from "@/lib/request-body";
import { PACH_CORS_HEADERS, pachCorsPreflight } from "@/lib/pach-public";

// A status report's free-text description; a paragraph at most.
const MAX_DESCRIPTION_LENGTH = 2000;

// How long a public (non-admin) outage report can stay in effect. The public
// widgets ask for 30 or 60 minutes; anything longer, scheduling and hiding
// are admin powers.
const MAX_PUBLIC_REPORT_MS = 60 * 60_000;

/** A date from the request body: null when absent, undefined when invalid. */
function parseDate(v: unknown): Date | null | undefined {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" && typeof v !== "number") return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/**
 * Ported from pach-hamishpat/server/routes/status-reports.js.
 *
 * Public GET — anyone can read non-hidden reports. Admin can pass
 * is_hidden=true to see moderated entries.
 *
 * Public POST — anyone can submit a status report. Reporter type is
 * forced to "admin" when an authenticated admin session is present so
 * the timeline labels stay honest, regardless of what the client sends.
 *
 * PATCH lives at /reports/[id] (admin only).
 */

function serialize(r: {
  id: number;
  status: string;
  description: string | null;
  reporterType: string;
  createdDate: Date;
  expiresAt: Date | null;
  isHidden: boolean;
  isScheduled: boolean;
  scheduledFrom: Date | null;
  scheduledUntil: Date | null;
}) {
  return {
    id: r.id,
    status: r.status,
    description: r.description,
    reporter_type: r.reporterType,
    created_date: r.createdDate.toISOString(),
    expires_at: r.expiresAt?.toISOString() ?? null,
    is_hidden: r.isHidden,
    is_scheduled: r.isScheduled,
    scheduled_from: r.scheduledFrom?.toISOString() ?? null,
    scheduled_until: r.scheduledUntil?.toISOString() ?? null,
  };
}

// The public board auto-refreshes every 10s per open tab, each time asking for
// up to 500 rows. Public (non-admin) lists are cached briefly; admins always
// read fresh so moderation shows up at once. A POST here clears the cache so
// a reporter sees their own report on the next refresh.
const LIST_CACHE_MS = 5_000;
const LIST_CACHE_MAX = 50;
const listCache = new Map<string, { at: number; body: ReturnType<typeof serialize>[] }>();

// Generous: the board polls 6×/min; this only stops a tight loop.
const GET_RATE_LIMIT = { limit: 60, windowMs: 60_000 };

export async function OPTIONS() {
  return pachCorsPreflight();
}

export async function GET(req: NextRequest) {
  const { rateLimit, getClientIp } = await import("@/lib/rate-limit");
  const limited = rateLimit(`pach-reports-get:${getClientIp(req)}`, GET_RATE_LIMIT);
  if (limited) {
    // Keep the 429 readable cross-origin, as /status does.
    for (const [k, v] of Object.entries(PACH_CORS_HEADERS)) {
      limited.headers.set(k, v);
    }
    return limited;
  }

  const sp = req.nextUrl.searchParams;
  const isHiddenRaw = sp.get("is_hidden");
  const status = sp.get("status");
  const limitRaw = sp.get("limit");
  const sortRaw = sp.get("sort") || "-created_date";

  // Only admins may read moderated (hidden) reports. Anonymous/guest callers
  // are always constrained to visible rows regardless of the is_hidden param.
  const isAdmin = (await auth())?.user?.role === "ADMIN";
  const where: Record<string, unknown> = {};
  if (!isAdmin) {
    where.isHidden = false;
  } else if (isHiddenRaw !== null) {
    where.isHidden = isHiddenRaw === "true" || isHiddenRaw === "1";
  }
  if (status) where.status = status;

  const desc = sortRaw.startsWith("-");
  const col = desc ? sortRaw.slice(1) : sortRaw;
  const sortMap: Record<string, "createdDate" | "id" | "status"> = {
    created_date: "createdDate",
    id: "id",
    status: "status",
  };
  const orderBy = { [sortMap[col] ?? "createdDate"]: desc ? "desc" : "asc" } as const;

  const limit = limitRaw ? Math.min(500, Math.max(1, Number(limitRaw) || 50)) : 50;

  const cacheKey = isAdmin ? null : JSON.stringify({ where, orderBy, limit });
  if (cacheKey) {
    const hit = listCache.get(cacheKey);
    if (hit && Date.now() - hit.at < LIST_CACHE_MS) {
      return NextResponse.json(hit.body, { headers: PACH_CORS_HEADERS });
    }
  }

  try {
    const rows = await prisma.pachReport.findMany({
      where,
      orderBy,
      take: limit,
    });
    const body = rows.map(serialize);
    if (cacheKey) {
      listCache.delete(cacheKey);
      listCache.set(cacheKey, { at: Date.now(), body });
      while (listCache.size > LIST_CACHE_MAX) {
        const oldest = listCache.keys().next().value;
        if (oldest === undefined) break;
        listCache.delete(oldest);
      }
    }
    // Documented alongside /status as a public read endpoint, so it has to be
    // reachable from a browser on another origin too. No `Cache-Control` is
    // set: the admin variant of this response is not the same document, and
    // the wildcard origin is only safe because CORS never sends the cookie
    // that would produce it.
    return NextResponse.json(body, {
      headers: PACH_CORS_HEADERS,
    });
  } catch (e) {
    console.error("GET /api/pach-hamishpat/reports", e);
    return NextResponse.json({ error: "שגיאה בטעינת דיווחים" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    // Public, unauthenticated endpoint — throttle per IP to prevent flooding.
    const { rateLimit, getClientIp } = await import("@/lib/rate-limit");
    const limited = rateLimit(`pach-reports:${getClientIp(req)}`, {
      limit: 10,
      windowMs: 60_000,
    });
    if (limited) return limited;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parsedBody = await readJsonBody<Record<string, any>>(req);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.data;
    const session = await auth();
    const isAdmin = session?.user?.role === "ADMIN";

    const status =
      body.status === "red" || body.status === "orange" || body.status === "green"
        ? body.status
        : "green";

    const description =
      typeof body.description === "string" ? body.description : null;
    if (description !== null && description.length > MAX_DESCRIPTION_LENGTH) {
      return NextResponse.json({ error: "התיאור ארוך מדי" }, { status: 400 });
    }

    const expiresAt = parseDate(body.expires_at);
    const scheduledFrom = parseDate(body.scheduled_from);
    const scheduledUntil = parseDate(body.scheduled_until);
    if (expiresAt === undefined || scheduledFrom === undefined || scheduledUntil === undefined) {
      return NextResponse.json({ error: "תאריך לא תקין" }, { status: 400 });
    }

    // Scheduling, hiding and open-ended outages are admin-only. Before this,
    // one anonymous POST could hold the public board at "red" until 2099 or
    // announce fake maintenance windows in the status API and the RSS feed.
    let data;
    if (isAdmin) {
      data = {
        status,
        description,
        reporterType: "admin",
        expiresAt,
        isHidden: !!body.is_hidden,
        isScheduled: !!body.is_scheduled,
        scheduledFrom,
        scheduledUntil,
      };
    } else {
      const latest = new Date(Date.now() + MAX_PUBLIC_REPORT_MS);
      data = {
        status,
        description,
        reporterType: "user",
        // A green report clears the board and has no expiry; an outage
        // report lasts at most MAX_PUBLIC_REPORT_MS.
        expiresAt:
          status === "green" ? null : expiresAt && expiresAt < latest ? expiresAt : latest,
        isHidden: false,
        isScheduled: false,
        scheduledFrom: null,
        scheduledUntil: null,
      };
    }

    const created = await prisma.pachReport.create({ data });
    listCache.clear();
    return NextResponse.json(serialize(created));
  } catch (e) {
    console.error("POST /api/pach-hamishpat/reports", e);
    return NextResponse.json({ error: "שגיאה ביצירת דיווח" }, { status: 500 });
  }
}
