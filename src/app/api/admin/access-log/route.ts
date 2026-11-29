// GET /api/admin/access-log — the "מי צפה" screen's data. ADMIN only.
//
// Query:
//   resourceType  submission | whatsapp_workspace | whatsapp_chat | whatsapp_media |
//                 timeline_project | timeline_media | access_log
//   resourceId    one record; also matches list rows that showed it (details.ids)
//   actor         part of the viewer's email
//   action        view | list | export | download
//   page, limit   paging (limit ≤ 200)
//
// Read-only: there is no write, update or delete here (the log is append-only;
// only scripts/db-retention-cleanup.ts purges rows older than 24 months).
// Reading the log is itself logged, since it lists who (guests included) saw what.

import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { actorFromSession, logAccessOrRefuse } from "@/lib/access-log";
import type { Prisma } from "@/generated/prisma/client";

export const dynamic = "force-dynamic";

const RESOURCE_TYPES = new Set([
  "submission",
  "whatsapp_workspace",
  "whatsapp_chat",
  "whatsapp_media",
  "timeline_project",
  "timeline_media",
  "access_log",
]);
const ACTIONS = new Set(["view", "list", "export", "download"]);

export async function GET(req: NextRequest) {
  const session = await auth();
  if (session?.user?.role !== "ADMIN") {
    return NextResponse.json({ error: "נדרשת הזדהות" }, { status: 401 });
  }

  const sp = req.nextUrl.searchParams;
  const resourceType = sp.get("resourceType")?.trim() || null;
  const resourceId = sp.get("resourceId")?.trim().slice(0, 100) || null;
  const actor = sp.get("actor")?.trim().toLowerCase().slice(0, 200) || null;
  const action = sp.get("action")?.trim() || null;
  const pageRaw = parseInt(sp.get("page") ?? "1", 10);
  const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.min(pageRaw, 10_000) : 1;
  const limitRaw = parseInt(sp.get("limit") ?? "50", 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 50;

  if (resourceType && !RESOURCE_TYPES.has(resourceType)) {
    return NextResponse.json({ error: "סוג משאב לא מוכר" }, { status: 400 });
  }
  if (action && !ACTIONS.has(action)) {
    return NextResponse.json({ error: "פעולה לא מוכרת" }, { status: 400 });
  }

  const and: Prisma.AccessLogWhereInput[] = [];
  if (resourceType) and.push({ resourceType });
  if (action) and.push({ action });
  if (actor) and.push({ actorEmail: { contains: actor } });
  if (resourceId) {
    // The record's own rows, plus list rows whose shown ids include it.
    and.push({
      OR: [
        { resourceId },
        { details: { path: ["ids"], array_contains: [resourceId] } },
      ],
    });
  }
  const where: Prisma.AccessLogWhereInput = and.length ? { AND: and } : {};

  try {
    const [rows, total] = await Promise.all([
      prisma.accessLog.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          actorEmail: true,
          actorRole: true,
          action: true,
          resourceType: true,
          resourceId: true,
          itemCount: true,
          details: true,
          ip: true,
          userAgent: true,
          createdAt: true,
        },
      }),
      prisma.accessLog.count({ where }),
    ]);

    const refused = await logAccessOrRefuse({
      actor: actorFromSession(session),
      action: "list",
      resourceType: "access_log",
      resourceId: null,
      count: rows.length,
      details: { filter: { resourceType, resourceId, actor, action }, page },
      from: req,
    });
    if (refused) return refused;

    return NextResponse.json(
      {
        entries: rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    console.error(
      "GET /api/admin/access-log error:",
      error instanceof Error ? error.name : "unknown",
    );
    return NextResponse.json({ error: "שגיאה בטעינת יומן הגישה" }, { status: 500 });
  }
}
