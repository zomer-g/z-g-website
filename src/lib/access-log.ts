// Access log: who read which personal data, written BEFORE it leaves the server.
//
// Finding N5 (tests/security/SECURITY-REPORT.md); the Privacy Protection (Data
// Security) Regulations 2017, reg. 10, want reads of a medium-security database
// recorded and the record kept 24 months.
//
// Rules for callers:
//   - Call logAccess() after the permission check and after the data is loaded,
//     but before it is returned. It throws AccessLogError if the row could not
//     be written; catch that and return accessLogUnavailable() (503) — never
//     serve personal data without the row. logAccessOrRefuse() does both.
//   - One insert per request. A list is one row with the count and the ids it
//     showed (details.ids), not one row per item.
//   - This module only inserts. The only delete path in the app is the 24-month
//     purge in scripts/db-retention-cleanup.ts; a DB trigger (created by
//     prisma/ensure-dashboard-content.ts) refuses updates and earlier deletes.

import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getClientIp } from "@/lib/rate-limit";
import type { Prisma } from "@/generated/prisma/client";

export const ACCESS_LOG_RETENTION_MONTHS = 24;

export type AccessAction = "view" | "list" | "export" | "download";

export type AccessResourceType =
  | "submission"
  | "whatsapp_workspace"
  | "whatsapp_chat"
  | "whatsapp_media"
  | "timeline_project"
  | "timeline_media"
  | "access_log";

export interface AccessActor {
  userId: string | null;
  email: string | null;
  role: string | null;
}

export interface AccessEntry {
  actor: AccessActor;
  action: AccessAction;
  resourceType: AccessResourceType;
  resourceId?: string | null;
  /** Rows a list returned. */
  count?: number;
  /** Ids shown, workspace/layer ids, filters. Never message text. */
  details?: Record<string, unknown>;
  /** The request (route handlers) or its headers (server components). */
  from?: Request | Headers;
}

/** Thrown when the access-log row could not be written; the caller must refuse. */
export class AccessLogError extends Error {
  constructor() {
    super("access log write failed");
    this.name = "AccessLogError";
  }
}

const MAX_IDS = 200;
const MAX_UA = 300;
const MAX_TEXT = 200;

/** Cap an id list so one entry stays small; flags `moreIds` when capped. */
export function idsDetail(ids: readonly string[]): { ids: string[]; moreIds?: true } {
  const unique = [...new Set(ids)];
  return unique.length > MAX_IDS
    ? { ids: unique.slice(0, MAX_IDS), moreIds: true }
    : { ids: unique };
}

export function truncate(s: string | null | undefined, max = MAX_TEXT): string | null {
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

function headersOf(from: Request | Headers | undefined): Headers | null {
  if (!from) return null;
  // Duck-typed: next/headers' ReadonlyHeaders is not guaranteed to be a Headers.
  return typeof (from as Headers).get === "function" ? (from as Headers) : (from as Request).headers;
}

/**
 * Write one access-log row. Throws AccessLogError on any failure (the DB error
 * itself is logged by code only — it can carry the inserted values).
 */
export async function logAccess(entry: AccessEntry): Promise<void> {
  const headers = headersOf(entry.from);
  // getClientIp only reads headers; share its proxy-hop logic for both shapes.
  const ip = headers ? getClientIp({ headers } as Request) : null;
  try {
    await prisma.accessLog.create({
      data: {
        actorId: entry.actor.userId,
        actorEmail: (entry.actor.email ?? "unknown").toLowerCase(),
        actorRole: entry.actor.role,
        action: entry.action,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId ?? null,
        itemCount: entry.count ?? null,
        details: (entry.details ?? undefined) as Prisma.InputJsonValue | undefined,
        ip: ip && ip !== "unknown" ? truncate(ip, 64) : null,
        userAgent: truncate(headers?.get("user-agent"), MAX_UA),
      },
    });
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String((err as { code: unknown }).code)
        : err instanceof Error
          ? err.name
          : "unknown";
    console.error(
      `[access-log] write failed (${code}); refusing ${entry.action} ${entry.resourceType}`,
    );
    throw new AccessLogError();
  }
}

/** The answer when the log could not be written: no data, 503. */
export function accessLogUnavailable(): NextResponse {
  return NextResponse.json(
    { error: "השירות אינו זמין כרגע. נסו שוב בעוד מספר דקות." },
    { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "30" } },
  );
}

/**
 * Log, or refuse: resolves to null once the row is written, or to a 503 the
 * caller returns instead of the data.
 *
 *   const refused = await logAccessOrRefuse({ ... });
 *   if (refused) return refused;
 */
export async function logAccessOrRefuse(entry: AccessEntry): Promise<NextResponse | null> {
  try {
    await logAccess(entry);
    return null;
  } catch (err) {
    if (err instanceof AccessLogError) return accessLogUnavailable();
    throw err;
  }
}

/** Actor from a NextAuth session object (routes that call auth() directly). */
export function actorFromSession(
  session: { user?: { id?: string | null; email?: string | null; role?: string | null } } | null,
): AccessActor {
  return {
    userId: session?.user?.id ?? null,
    email: session?.user?.email?.toLowerCase() ?? null,
    role: session?.user?.role ?? null,
  };
}
