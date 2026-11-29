"use client";

// Shared rendering for the access log: the full "מי צפה" screen
// (/admin/access-log) and the "who viewed this" box on a single record.

import { useEffect, useState } from "react";
import Link from "next/link";
import { Eye, Loader2 } from "lucide-react";

export interface AccessLogEntry {
  id: number;
  actorEmail: string;
  actorRole: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  itemCount: number | null;
  details: Record<string, unknown> | null;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
}

export interface AccessLogFilter {
  resourceType?: string;
  resourceId?: string;
  actor?: string;
  action?: string;
}

export const RESOURCE_LABELS: Record<string, string> = {
  submission: "פניות",
  whatsapp_workspace: "ווטסאפ — סביבת עבודה",
  whatsapp_chat: "ווטסאפ — שיחה",
  whatsapp_media: "ווטסאפ — קובץ",
  timeline_project: "ציר זמן — פרויקט",
  timeline_media: "ציר זמן — קובץ",
  access_log: "יומן הגישה",
};

export const ACTION_LABELS: Record<string, string> = {
  view: "צפייה",
  list: "רשימה",
  export: "ייצוא",
  download: "הורדה",
};

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString("he-IL", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function resourceHref(type: string, id: string | null, details: Record<string, unknown> | null) {
  if (!id) return null;
  if (type === "whatsapp_workspace") return `/admin/whatsapp/${id}`;
  if (type === "whatsapp_chat" && typeof details?.workspaceId === "string") {
    return `/admin/whatsapp/${details.workspaceId}`;
  }
  if (type === "timeline_project") return `/admin/timeline/${id}`;
  return null;
}

export function useAccessLog(filter: AccessLogFilter, page: number, limit: number) {
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (filter.resourceType) params.set("resourceType", filter.resourceType);
  if (filter.resourceId) params.set("resourceId", filter.resourceId);
  if (filter.actor) params.set("actor", filter.actor);
  if (filter.action) params.set("action", filter.action);
  const query = params.toString();

  // The result remembers which query it answers; while it doesn't match the
  // current one, a load is in flight. (No synchronous setState in the effect.)
  const [result, setResult] = useState<{
    query: string;
    entries: AccessLogEntry[];
    total: number;
    error: string | null;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const done = (entries: AccessLogEntry[], total: number, error: string | null) => {
      if (!cancelled) setResult({ query, entries, total, error });
    };
    fetch(`/api/admin/access-log?${query}`, { cache: "no-store" })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) done([], 0, data.error || "שגיאה בטעינת יומן הגישה");
        else done(data.entries ?? [], data.pagination?.total ?? 0, null);
      })
      .catch(() => done([], 0, "שגיאה בטעינת יומן הגישה"));
    return () => {
      cancelled = true;
    };
  }, [query]);

  const current = result?.query === query ? result : null;
  return {
    entries: current?.entries ?? [],
    total: current?.total ?? 0,
    loading: current === null,
    error: current?.error ?? null,
  };
}

export function AccessLogTable({
  entries,
  compact = false,
}: {
  entries: AccessLogEntry[];
  compact?: boolean;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-right text-sm">
        <thead className="border-b border-border text-xs text-muted">
          <tr>
            <th className="px-2 py-2 font-medium">מתי</th>
            <th className="px-2 py-2 font-medium">מי</th>
            <th className="px-2 py-2 font-medium">פעולה</th>
            {!compact && <th className="px-2 py-2 font-medium">על מה</th>}
            <th className="px-2 py-2 font-medium">פריטים</th>
            {!compact && <th className="px-2 py-2 font-medium">כתובת IP</th>}
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => {
            const href = resourceHref(e.resourceType, e.resourceId, e.details);
            return (
              <tr key={e.id} className="border-b border-border/60 align-top">
                <td className="whitespace-nowrap px-2 py-2 text-xs text-muted" dir="ltr">
                  {formatDateTime(e.createdAt)}
                </td>
                <td className="px-2 py-2">
                  <span className="font-medium" dir="ltr">{e.actorEmail}</span>
                  {e.actorRole && e.actorRole !== "ADMIN" && (
                    <span className="mr-1 rounded bg-amber-100 px-1 text-xs text-amber-800">אורח</span>
                  )}
                </td>
                <td className="px-2 py-2">{ACTION_LABELS[e.action] ?? e.action}</td>
                {!compact && (
                  <td className="px-2 py-2">
                    <div>{RESOURCE_LABELS[e.resourceType] ?? e.resourceType}</div>
                    {e.resourceId && (
                      <div className="text-xs text-muted" dir="ltr">
                        {href ? (
                          <Link href={href} className="text-primary hover:underline">
                            {e.resourceId}
                          </Link>
                        ) : (
                          e.resourceId
                        )}
                      </div>
                    )}
                    {typeof e.details?.search === "string" && e.details.search && (
                      <div className="text-xs text-muted">חיפוש: {e.details.search}</div>
                    )}
                  </td>
                )}
                <td className="px-2 py-2">{e.itemCount ?? "—"}</td>
                {!compact && (
                  <td className="px-2 py-2 text-xs text-muted" dir="ltr" title={e.userAgent ?? undefined}>
                    {e.ip ?? "—"}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** "Who viewed this" box for one record (e.g. a contact submission). */
export function WhoViewed({ resourceType, resourceId }: { resourceType: string; resourceId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-4 rounded-lg border border-border bg-white p-3">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="inline-flex items-center gap-2 text-sm font-medium text-primary hover:underline"
        >
          <Eye size={14} />
          {open ? "הסתר מי צפה" : "מי צפה בפנייה זו"}
        </button>
        <Link
          href={`/admin/access-log?resourceType=${encodeURIComponent(resourceType)}&resourceId=${encodeURIComponent(resourceId)}`}
          className="text-xs text-muted hover:underline"
        >
          ביומן המלא
        </Link>
      </div>
      {open && <WhoViewedList resourceType={resourceType} resourceId={resourceId} />}
    </div>
  );
}

function WhoViewedList({ resourceType, resourceId }: { resourceType: string; resourceId: string }) {
  const { entries, total, loading, error } = useAccessLog({ resourceType, resourceId }, 1, 20);
  if (loading) {
    return (
      <div className="flex justify-center py-3">
        <Loader2 className="h-4 w-4 animate-spin text-primary" />
      </div>
    );
  }
  if (error) return <p className="mt-2 text-xs text-error">{error}</p>;
  if (entries.length === 0) return <p className="mt-2 text-xs text-muted">אין רישומי צפייה.</p>;
  return (
    <div className="mt-2">
      <AccessLogTable entries={entries} compact />
      {total > entries.length && (
        <p className="mt-1 text-xs text-muted">
          מוצגות {entries.length} מתוך {total} צפיות.
        </p>
      )}
    </div>
  );
}
