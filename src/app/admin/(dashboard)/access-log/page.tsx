"use client";

// "מי צפה" — who read personal data (submissions, WhatsApp, timeline), from the
// append-only access log. The admin layout already restricts this to ADMIN;
// the API (/api/admin/access-log) checks again on every call.

import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Eye, Loader2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import {
  ACTION_LABELS,
  AccessLogTable,
  RESOURCE_LABELS,
  useAccessLog,
  type AccessLogFilter,
} from "@/components/admin/access-log-table";

const PAGE_SIZE = 50;

const inputClass =
  "rounded-lg border border-border bg-white px-3 py-1.5 text-sm focus:border-primary focus:outline-none";

export default function AdminAccessLogPage() {
  // useSearchParams needs a Suspense boundary in a client page.
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center py-20">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </div>
      }
    >
      <AccessLogScreen />
    </Suspense>
  );
}

function AccessLogScreen() {
  // Links such as "who viewed this submission" open the screen pre-filtered.
  const sp = useSearchParams();
  const initial: AccessLogFilter = {
    resourceType: sp.get("resourceType") ?? undefined,
    resourceId: sp.get("resourceId") ?? undefined,
    actor: sp.get("actor") ?? undefined,
    action: sp.get("action") ?? undefined,
  };
  // Draft = what's typed; filter = what's applied (on submit).
  const [draft, setDraft] = useState<AccessLogFilter>(initial);
  const [filter, setFilter] = useState<AccessLogFilter>(initial);
  const [page, setPage] = useState(1);

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Eye className="h-6 w-6 text-primary" />
        <h1 className="text-2xl font-bold text-primary-dark">מי צפה</h1>
      </div>
      <p className="text-sm text-muted">
        כל צפייה בפניות, בצ&apos;אטים של ווטסאפ ובצירי זמן נרשמת לפני שהמידע נשלח. היומן אינו ניתן
        לעריכה, ורשומות נמחקות אוטומטית אחרי 24 חודשים.
      </p>

      <Card>
        <CardContent className="p-4">
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              setPage(1);
              setFilter({
                resourceType: draft.resourceType || undefined,
                resourceId: draft.resourceId?.trim() || undefined,
                actor: draft.actor?.trim() || undefined,
                action: draft.action || undefined,
              });
            }}
          >
            <label className="flex flex-col gap-1 text-xs text-muted">
              משאב
              <select
                className={inputClass}
                value={draft.resourceType ?? ""}
                onChange={(e) => setDraft((d) => ({ ...d, resourceType: e.target.value }))}
              >
                <option value="">הכל</option>
                {Object.entries(RESOURCE_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted">
              מזהה רשומה
              <input
                className={inputClass}
                dir="ltr"
                value={draft.resourceId ?? ""}
                onChange={(e) => setDraft((d) => ({ ...d, resourceId: e.target.value }))}
                placeholder="id"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted">
              צופה (אימייל)
              <input
                className={inputClass}
                dir="ltr"
                value={draft.actor ?? ""}
                onChange={(e) => setDraft((d) => ({ ...d, actor: e.target.value }))}
                placeholder="name@example.com"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted">
              פעולה
              <select
                className={inputClass}
                value={draft.action ?? ""}
                onChange={(e) => setDraft((d) => ({ ...d, action: e.target.value }))}
              >
                <option value="">הכל</option>
                {Object.entries(ACTION_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="submit"
              className="rounded-lg bg-primary px-4 py-1.5 text-sm font-medium text-white hover:bg-primary/90"
            >
              סינון
            </button>
            <button
              type="button"
              className="rounded-lg border border-border bg-white px-4 py-1.5 text-sm hover:bg-muted-bg"
              onClick={() => {
                setDraft({});
                setFilter({});
                setPage(1);
              }}
            >
              ניקוי
            </button>
          </form>
        </CardContent>
      </Card>

      <AccessLogResults filter={filter} page={page} setPage={setPage} />
    </div>
  );
}

function AccessLogResults({
  filter,
  page,
  setPage,
}: {
  filter: AccessLogFilter;
  page: number;
  setPage: (p: number) => void;
}) {
  const { entries, total, loading, error } = useAccessLog(filter, page, PAGE_SIZE);
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <Card>
      <CardContent className="p-4">
        {loading ? (
          <div className="flex justify-center py-10">
            <Loader2 className="h-6 w-6 animate-spin text-primary" />
          </div>
        ) : error ? (
          <p className="py-6 text-center text-sm text-error">{error}</p>
        ) : entries.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted">אין רישומים התואמים לסינון.</p>
        ) : (
          <>
            <AccessLogTable entries={entries} />
            <div className="mt-4 flex items-center justify-between text-sm text-muted">
              <span>{total} רישומים</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => setPage(page - 1)}
                  className="rounded border border-border px-2 py-1 disabled:opacity-40"
                >
                  הקודם
                </button>
                <span>
                  {page} / {totalPages}
                </span>
                <button
                  type="button"
                  disabled={page >= totalPages}
                  onClick={() => setPage(page + 1)}
                  className="rounded border border-border px-2 py-1 disabled:opacity-40"
                >
                  הבא
                </button>
              </div>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
