"use client";

import { humanFetch } from "@/lib/human-fetch";
import { SignInNotice, openRangeText, useResultsHeldBack } from "@/components/sign-in-notice";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  usePathname,
  useRouter,
  useSearchParams,
  type ReadonlyURLSearchParams,
} from "next/navigation";
import type { Guideline } from "@/types/guideline";
import { DateInputIL } from "@/components/ui/date-input-il";
import { ShareLinkButton } from "@/components/ui/share-link-button";
import { MobileFilters, MobileFiltersButton } from "@/components/ui/mobile-filters";

// 24 = LCM(1, 2, 3) × 4 — keeps every full page row-aligned across the
// 1-col / 2-col / 3-col breakpoints so there's never a half-row at the end.
const PAGE_SIZE = 24;

const C_PRIMARY = "#1a365d";
// 7.29:1 on the #e1ecf3 badge tint and 8.75:1 on white — the old
// #2a6f97 sat at 4.58:1 there, passing AA but not AAA.
const C_PD = "#1c5069";
const C_OTHER = "#e07b54";

const dateFmt = new Intl.DateTimeFormat("he-IL", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// A cold corpus takes the server up to a minute to pull from upstream. Retry
// quietly for about that long before admitting defeat to the reader.
const WARMING_RETRY_MS = 8_000;
const WARMING_MAX_ATTEMPTS = 8;

function fmtDate(s: string | null | undefined) {
  if (!s) return "—";
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return dateFmt.format(d);
}

interface Filters {
  q: string;
  date_from: string;
  date_to: string;
  sources: string[];
}

const EMPTY_FILTERS: Filters = {
  q: "",
  date_from: "",
  date_to: "",
  sources: [],
};

interface SourceFacet {
  label: string;
  count: number;
}

interface SearchResponse {
  total: number;
  skip: number;
  limit: number;
  items: Guideline[];
  snippets?: string[];
  relevance?: number[];
  facets?: { sources: SourceFacet[] };
  // Admin-configured extras (present on the listing endpoint; optional).
  filterFields?: { key: string; label: string; control: "text" | "select" | "number" | "date" | "yearrange" | "boolean" }[];
  sortFields?: { key: string; label: string }[];
  displayFields?: string[];
  filterOptions?: Record<string, string[]>;
}

/* ── Admin-configured user-filter values ── */
type SortDir = "asc" | "desc";
type UserFilterValue =
  | string
  | { min?: number; max?: number }
  | { from?: string; to?: string };

// Filter keys are dotted paths ("meta.report_year"); flatten them into
// something usable as a DOM id so every control can point at its label
// (WCAG 1.3.1 / 3.3.2).
function fieldDomId(key: string): string {
  return `flt-${key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

function isUserFilterActive(v: UserFilterValue | undefined): boolean {
  if (v == null) return false;
  if (typeof v === "string") return v.trim() !== "";
  if (typeof v === "object") return Object.values(v).some((x) => x != null && x !== "");
  return false;
}

function fmtGFieldValue(v: unknown): string {
  if (v == null || v === "") return "—";
  if (Array.isArray(v)) return v.map(fmtGFieldValue).join(", ");
  if (typeof v === "number") return v.toLocaleString("he-IL");
  if (typeof v === "boolean") return v ? "כן" : "לא";
  return String(v);
}

function gFieldLabel(key: string): string {
  const tail = key.includes(".") ? key.split(".").slice(1).join(".") : key;
  return tail.replace(/_/g, " ");
}

function gOptionLabel(o: string): string {
  if (o === "true") return "כן";
  if (o === "false") return "לא";
  return o;
}

function buildQs(filters: Filters, skip: number) {
  const p = new URLSearchParams();
  p.set("limit", String(PAGE_SIZE));
  p.set("skip", String(skip));
  if (filters.q.trim()) p.set("q", filters.q.trim());
  if (filters.date_from) p.set("date_from", filters.date_from);
  if (filters.date_to) p.set("date_to", filters.date_to);
  for (const s of filters.sources) p.append("source", s);
  return p.toString();
}

/* ── URL ⇄ filter helpers ──
   The dashboard's applied filters live in the page URL so users can share
   a link that already contains their query, date range, source picks and
   even page number. URLSearchParams handles percent-encoding of operators
   like double-quotes, so a query like `"מצלמות גוף"` round-trips cleanly. */

function filtersFromSearchParams(sp: ReadonlyURLSearchParams): Filters {
  return {
    q: sp.get("q") ?? "",
    date_from: sp.get("date_from") ?? "",
    date_to: sp.get("date_to") ?? "",
    sources: sp.getAll("source").filter(Boolean),
  };
}

function skipFromSearchParams(sp: ReadonlyURLSearchParams): number {
  const n = Number(sp.get("skip"));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function filtersToSearchParams(f: Filters, s: number): URLSearchParams {
  const p = new URLSearchParams();
  if (f.q.trim()) p.set("q", f.q.trim());
  if (f.date_from) p.set("date_from", f.date_from);
  if (f.date_to) p.set("date_to", f.date_to);
  for (const x of f.sources) p.append("source", x);
  if (s > 0) p.set("skip", String(s));
  return p;
}

function SkeletonCard() {
  return (
    <div className="rounded-xl shadow-md border border-gray-200 bg-white p-5 animate-pulse">
      <div className="h-3 w-1/3 bg-gray-200 rounded mb-3" />
      <div className="h-4 w-3/4 bg-gray-200 rounded mb-2" />
      <div className="h-3 w-1/2 bg-gray-200 rounded mb-4" />
      <div className="h-3 w-2/3 bg-gray-200 rounded" />
    </div>
  );
}

function Badge({
  children,
  color = C_PRIMARY,
  bg = "#e6edf5",
}: {
  children: React.ReactNode;
  color?: string;
  bg?: string;
}) {
  return (
    <span
      className="inline-block text-xs font-semibold rounded-md px-2 py-0.5"
      style={{ color, background: bg }}
    >
      {children}
    </span>
  );
}

// Keys we render explicitly (or that are duplicated as top-level fields). Anything
// in csv_row that doesn't appear here gets shown generically in the metadata block.
const CSV_ROW_SKIP = new Set([
  "_id",
  "rank",
]);

function isDisplayableValue(value: unknown): value is string | number | boolean {
  if (value == null) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  return false;
}

function fmtValue(value: unknown): string {
  if (typeof value === "boolean") return value ? "כן" : "לא";
  if (typeof value === "number") return value.toLocaleString("he-IL");
  return String(value);
}

// Wrap each query term inside the snippet with a highlight span so the user
// sees why this card was returned. Falls back to a plain text node when there
// are no terms to highlight.
function HighlightedSnippet({ text, query }: { text: string; query: string }) {
  if (!text) return null;
  const terms = query
    .split(/\s+/)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .filter((t) => t.length >= 2);
  if (terms.length === 0) return <>{text}</>;
  const re = new RegExp(`(${terms.join("|")})`, "gi");
  const parts = text.split(re);
  return (
    <>
      {parts.map((part, i) =>
        re.test(part) ? (
          <mark key={i} className="bg-yellow-100 text-inherit px-0.5 rounded">
            {part}
          </mark>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

// Tier colors are tuned for AAA (>= 7:1 contrast vs. white text), not the
// brighter Tailwind defaults that fail at smaller sizes.
function relevanceTier(score: number): {
  bg: string;
  text: string;
  label: string;
} {
  if (score >= 75) return { bg: "#14532d", text: "#ffffff", label: "התאמה גבוהה" };
  if (score >= 55) return { bg: "#166534", text: "#ffffff", label: "התאמה טובה" };
  if (score >= 35) return { bg: "#92400e", text: "#ffffff", label: "התאמה בינונית" };
  return { bg: "#374151", text: "#ffffff", label: "התאמה חלשה" };
}

function GuidelineCard({
  doc,
  snippet,
  query,
  relevance,
  displayFields = [],
}: {
  doc: Guideline;
  snippet?: string;
  query?: string;
  relevance?: number;
  displayFields?: string[];
}) {
  const [open, setOpen] = useState(false);

  // Admin-configured extra display fields (read from the flat doc).
  const docRec = doc as unknown as Record<string, unknown>;
  const extraFields = displayFields
    .map((key) => {
      const raw = key.includes(".") ? key.split(".").slice(1).join(".") : key;
      return { key, label: gFieldLabel(key), value: docRec[raw] };
    })
    .filter((f) => f.value != null && f.value !== "");
  const supersedesText = Array.isArray(doc.supersedes)
    ? doc.supersedes.join(", ")
    : doc.supersedes || "";

  const csvRowEntries = Object.entries(doc.csv_row || {})
    .filter(([key, value]) => {
      if (CSV_ROW_SKIP.has(key)) return false;
      if (!isDisplayableValue(value)) return false;
      const str = String(value).trim();
      // Skip giant text fields (likely OCR/text dumps that bloat the card).
      if (str.length > 600) return false;
      return true;
    });

  const detailHref = `/guidelines/${doc.id}`;

  return (
    <article
      className="relative rounded-xl shadow-md border border-gray-200 bg-white p-5 hover:shadow-lg transition flex flex-col"
      dir="rtl"
    >
      {/* Stretched link: covers the whole card, navigates to the dedicated
          detail page. Inner interactive elements (PDF button, expand toggle,
          share button) carry `relative z-10` so they stay clickable above. */}
      <Link
        href={detailHref}
        aria-label={`פרטי הנחיה: ${doc.document_title || doc.filename || "ללא כותרת"}`}
        className="absolute inset-0 z-0 rounded-xl focus-visible:ring-2 focus-visible:ring-offset-2"
        style={{ outlineColor: C_PRIMARY }}
      />

      <div className="relative z-10 flex items-start gap-2 mb-2 flex-wrap">
        {doc.source_label ? (
          <Badge color={C_PD} bg="#e1ecf3">
            {doc.source_label}
          </Badge>
        ) : null}
        {doc.directive_number ? (
          <Badge color={C_OTHER} bg="#fbe9e0">
            הנחיה {doc.directive_number}
          </Badge>
        ) : null}
        {typeof relevance === "number" ? (
          (() => {
            const tier = relevanceTier(relevance);
            return (
              <span
                className="inline-flex items-center gap-1 text-xs font-semibold rounded-md px-2 py-0.5"
                style={{ background: tier.bg, color: tier.text }}
                title={`${tier.label} — ${relevance}/100`}
              >
                <span>{tier.label}</span>
                <span className="opacity-80">{relevance}</span>
              </span>
            );
          })()
        ) : null}
        <ShareLinkButton
          url={detailHref}
          title={doc.document_title || doc.filename || "הנחיה"}
          text={
            doc.document_title
              ? `הנחיה: ${doc.document_title}`
              : undefined
          }
          compact
          className="ms-auto"
        />
      </div>

      <h3
        className="relative z-10 text-base font-bold leading-snug mb-2 pointer-events-none"
        style={{ color: C_PRIMARY }}
      >
        {doc.document_title || doc.filename || "ללא כותרת"}
      </h3>

      <div className="relative z-10 text-sm text-gray-700 mb-1 pointer-events-none">
        <span className="font-semibold">תאריך פרסום:</span> {fmtDate(doc.document_date)}
      </div>
      {doc.topic ? (
        <div className="relative z-10 text-sm text-gray-700 mb-1 pointer-events-none">
          <span className="font-semibold">תחום:</span> {doc.topic}
        </div>
      ) : null}
      {extraFields.length > 0 ? (
        <div className="relative z-10 text-sm text-gray-700 mb-1 space-y-0.5 pointer-events-none">
          {extraFields.map((f) => (
            <div key={f.key}>
              <span className="font-semibold">{f.label}:</span>{" "}
              {fmtGFieldValue(f.value)}
            </div>
          ))}
        </div>
      ) : null}
      {doc.summary ? (
        <p className="relative z-10 text-sm text-gray-600 leading-relaxed mt-2 line-clamp-3 pointer-events-none">
          {doc.summary}
        </p>
      ) : null}

      {snippet ? (
        <div className="relative z-10 mt-3 rounded-md bg-amber-50 border-r-2 border-amber-300 px-3 py-2 text-xs leading-relaxed text-gray-800 pointer-events-none">
          <div className="text-[10px] font-semibold text-amber-700 mb-1 uppercase tracking-wide">
            התאמה בטקסט
          </div>
          <HighlightedSnippet text={snippet} query={query ?? ""} />
        </div>
      ) : null}

      {open ? (
        <div className="relative z-10 border-t border-gray-100 pt-3 mt-3 space-y-2 text-sm text-gray-800 pointer-events-none">
          {doc.effective_date ? (
            <div>
              <span className="font-semibold">תחילת תוקף:</span>{" "}
              {fmtDate(doc.effective_date)}
            </div>
          ) : null}
          {supersedesText ? (
            <div>
              <span className="font-semibold">מחליף את:</span>{" "}
              <span className="text-gray-700">{supersedesText}</span>
            </div>
          ) : null}

          {csvRowEntries.length > 0 ? (
            <div className="border-t border-gray-100 pt-2 mt-2">
              <div className="text-xs font-semibold text-gray-700 mb-1.5">
                מטא-דאטה נוספת
              </div>
              <dl className="grid grid-cols-1 gap-1">
                {csvRowEntries.map(([key, value]) => (
                  <div key={key} className="text-sm">
                    <dt className="inline font-semibold text-gray-700">{key}:</dt>{" "}
                    <dd className="inline text-gray-700">{fmtValue(value)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ) : null}

          {doc.over_collected_at || doc.over_imported_at || doc.over_version_number ? (
            <div className="border-t border-gray-100 pt-2 mt-2 text-xs text-gray-700 space-y-1">
              {doc.over_version_number != null ? (
                <div>גרסת מאגר: {doc.over_version_number}</div>
              ) : null}
              {doc.over_collected_at ? (
                <div>נאסף מאתר הממשלה: {fmtDate(doc.over_collected_at)}</div>
              ) : null}
              {doc.over_imported_at ? (
                <div>יובא למערכת: {fmtDate(doc.over_imported_at)}</div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="relative z-10 mt-auto pt-4 flex items-center gap-3 flex-wrap">
        <a
          href={`/api/guidelines/documents/${doc.id}/file`}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="text-sm font-semibold rounded-md px-3 py-1.5 text-white transition"
          style={{ background: C_PRIMARY }}
        >
          קובץ PDF
        <span className="sr-only"> (נפתח בלשונית חדשה)</span>
        </a>
        <button
          type="button"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setOpen((v) => !v);
          }}
          className="text-sm font-semibold rounded-md px-3 py-1.5 text-gray-600 hover:text-gray-900 transition mr-auto"
        >
          {open ? "צמצום" : "פרטים נוספים"}
        </button>
      </div>
    </article>
  );
}

export function GuidelinesDashboard() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // Applied filters and current page are derived from the URL — so a copied
  // address bar with `?q="מצלמות גוף"&source=פרקליט המדינה&skip=24` reproduces
  // the same view on someone else's screen.
  const filters = useMemo(() => filtersFromSearchParams(searchParams), [searchParams]);
  const skip = useMemo(() => skipFromSearchParams(searchParams), [searchParams]);

  // Draft state lives only for the search/date inputs that wait for the
  // user to press "סנן". Sources and pagination commit instantly so they
  // don't need a draft. We seed draft from the URL on the first render so
  // a shared link visibly pre-fills the search box, then leave it under
  // the user's exclusive control after that.
  const [draft, setDraft] = useState<Filters>(filters);
  const draftHydratedRef = useRef(false);
  useEffect(() => {
    if (!draftHydratedRef.current) {
      setDraft(filters);
      draftHydratedRef.current = true;
    }
  }, [filters]);

  const [data, setData] = useState<SearchResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // True while the server reports the corpus is still loading after a restart.
  const [warming, setWarming] = useState(false);
  const warmingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // AbortController — cancel the in-flight request when a newer one starts,
  // so a slow older response can never overwrite a newer one.
  const abortRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      if (warmingTimer.current) clearTimeout(warmingTimer.current);
      abortRef.current?.abort();
    },
    [],
  );

  // Admin-configured extras — local state (not URL).
  const [userFiltersDraft, setUserFiltersDraft] = useState<Record<string, UserFilterValue>>({});
  const [userFilters, setUserFilters] = useState<Record<string, UserFilterValue>>({});
  const [configSort, setConfigSort] = useState<{ key: string; dir: SortDir } | null>(null);

  const fetchData = useCallback(
    async (
      f: Filters,
      s: number,
      uf: Record<string, UserFilterValue>,
      cs: { key: string; dir: SortDir } | null,
      attempt = 0,
    ) => {
      abortRef.current?.abort();
      // A pending warming retry belongs to the older search — drop it.
      if (warmingTimer.current) {
        clearTimeout(warmingTimer.current);
        warmingTimer.current = null;
      }
      const controller = new AbortController();
      abortRef.current = controller;
      let retryScheduled = false;

      setLoading(true);
      setError(null);
      try {
        // Hybrid search whenever the user typed a query; fall back to the
        // straight listing when the search box is empty.
        const hasQuery = f.q.trim().length > 0;
        let qs = buildQs(f, s);
        const activeUf = Object.entries(uf).filter(([, v]) => isUserFilterActive(v));
        if (activeUf.length > 0) {
          qs += `&userFilters=${encodeURIComponent(
            JSON.stringify(Object.fromEntries(activeUf)),
          )}`;
        }
        if (cs) qs += `&sort=${encodeURIComponent(cs.key)}&dir=${cs.dir}`;
        const url = hasQuery
          ? `/api/guidelines/search?${qs}`
          : `/api/guidelines/documents?${qs}`;
        const res = await humanFetch(url, { signal: controller.signal });

        // 503 + warming means the corpus is still loading upstream after a
        // restart — not a failure. Keep the spinner up and retry rather than
        // showing an error the reader can do nothing about.
        if (res.status === 503) {
          const body = await res.json().catch(() => null);
          if (controller.signal.aborted) return;
          if (body?.warming && attempt < WARMING_MAX_ATTEMPTS) {
            setWarming(true);
            retryScheduled = true;
            warmingTimer.current = setTimeout(() => {
              warmingTimer.current = null;
              void fetchData(f, s, uf, cs, attempt + 1);
            }, WARMING_RETRY_MS);
            return; // stay in the loading state; the retry resolves it
          }
          setWarming(false);
          throw new Error(
            body?.error || "מאגר ההנחיות בטעינה. רעננו את העמוד בעוד רגע.",
          );
        }

        if (!res.ok) {
          const body = await res.json().catch(() => null);
          throw new Error(body?.error || `HTTP ${res.status}`);
        }
        const json = (await res.json()) as SearchResponse;
        if (controller.signal.aborted) return;
        setWarming(false);
        setData(json);
      } catch (e) {
        if (controller.signal.aborted || (e instanceof Error && e.name === "AbortError")) return;
        console.error(e);
        setError(e instanceof Error ? e.message : "שגיאה בטעינת ההנחיות.");
        setData(null);
      } finally {
        if (!controller.signal.aborted && !retryScheduled) setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    fetchData(filters, skip, userFilters, configSort);
  }, [fetchData, filters, skip, userFilters, configSort]);

  // Single channel for changing applied state: write to the URL, the
  // memos pick it up, the fetch effect re-runs. Using replace() avoids
  // pushing every keystroke / page click onto the history stack — back
  // button still works, it just lands on the URL the user navigated to.
  const navigate = useCallback(
    (f: Filters, s: number) => {
      const qs = filtersToSearchParams(f, s).toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [router, pathname],
  );

  const applyFilters = () => navigate(draft, 0);
  const clearFilters = () => {
    setDraft(EMPTY_FILTERS);
    navigate(EMPTY_FILTERS, 0);
  };

  // Admin-configured extras pulled from the response.
  const extraFilterFields = data?.filterFields ?? [];
  const extraSortFields = data?.sortFields ?? [];
  const extraDisplayFields = data?.displayFields ?? [];
  const gFilterOptions = data?.filterOptions ?? {};
  const applyUserFilters = () => {
    setUserFilters(userFiltersDraft);
    navigate(filters, 0);
  };
  const clearUserFilters = () => {
    setUserFiltersDraft({});
    setUserFilters({});
    navigate(filters, 0);
  };
  const setUf = (key: string, value: UserFilterValue) =>
    setUserFiltersDraft((d) => ({ ...d, [key]: value }));

  // Source pills are an "active" filter — toggling applies immediately and
  // resets pagination, no need to press "סנן".
  const toggleSourceImmediate = (s: string) => {
    const next = filters.sources.includes(s)
      ? filters.sources.filter((x) => x !== s)
      : [...filters.sources, s];
    navigate({ ...filters, sources: next }, 0);
  };
  const clearAllSourcesImmediate = () => {
    navigate({ ...filters, sources: [] }, 0);
  };

  const facetSources: SourceFacet[] = data?.facets?.sources ?? [];

  const total = data?.total ?? 0;
  const heldBack = useResultsHeldBack();
  const pageStart = total === 0 ? 0 : skip + 1;
  const pageEnd = Math.min(skip + PAGE_SIZE, total);
  const canPrev = skip > 0;
  const canNext = skip + PAGE_SIZE < total;

  return (
    <div dir="rtl">
      <MobileFilters>
      {/* Filters */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 mb-6">
        {/* Free-text search */}
        <div className="mb-3">
          <label
            htmlFor="guidelines-q"
            className="block text-xs font-semibold text-gray-700 mb-1"
          >
            חיפוש חופשי
          </label>
          <input
            id="guidelines-q"
            type="text"
            placeholder="חיפוש בכותרת ובתוכן ההנחיות"
            value={draft.q}
            onChange={(e) => setDraft((d) => ({ ...d, q: e.target.value }))}
            onKeyDown={(e) => {
              if (e.key === "Enter") applyFilters();
            }}
            className="w-full border border-border-control rounded-md px-3 py-2 text-sm"
          />
        </div>

        <MobileFiltersButton className="mb-3" />

        {/* Date range */}
        <div className="mf-collapse grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="gd-date-from" className="block text-xs font-semibold text-gray-700 mb-1">
              מתאריך
            </label>
            <DateInputIL
              id="gd-date-from"
              value={draft.date_from}
              onChange={(iso) => setDraft((d) => ({ ...d, date_from: iso }))}
              className="w-full border border-border-control rounded-md px-2 py-1.5 text-sm"
            />
          </div>
          <div>
            <label htmlFor="gd-date-to" className="block text-xs font-semibold text-gray-700 mb-1">
              עד תאריך
            </label>
            <DateInputIL
              id="gd-date-to"
              value={draft.date_to}
              onChange={(iso) => setDraft((d) => ({ ...d, date_to: iso }))}
              className="w-full border border-border-control rounded-md px-2 py-1.5 text-sm"
            />
          </div>
        </div>

        {/* Source facet pills — derived from current results, applied instantly. */}
        <div className="mf-collapse">
        {facetSources.length > 0 || filters.sources.length > 0 ? (
          <div className="mt-4">
            <div className="flex items-center justify-between mb-2 gap-2 flex-wrap">
              {/* Pills are toggle buttons, not inputs — a group caption,
                  not a label element. The pill list points back at it. */}
              <span id="facet-sources-label" className="block text-xs font-semibold text-gray-600">
                מקורות בתוצאות הנוכחיות (לחיצה מסננת מיד)
              </span>
              {filters.sources.length > 0 ? (
                <button
                  type="button"
                  onClick={clearAllSourcesImmediate}
                  className="text-xs font-semibold text-gray-600 hover:underline"
                >
                  ניקוי סינון מקור
                </button>
              ) : null}
            </div>
            <div role="group" aria-labelledby="facet-sources-label" className="flex flex-wrap gap-2">
              {facetSources.map((f) => {
                const active = filters.sources.includes(f.label);
                return (
                  <button
                    key={f.label}
                    type="button"
                    onClick={() => toggleSourceImmediate(f.label)}
                    aria-pressed={active}
                    className="text-xs font-semibold rounded-full px-3 py-1 border transition inline-flex items-center gap-1.5"
                    style={
                      active
                        ? {
                            background: C_PRIMARY,
                            color: "white",
                            borderColor: C_PRIMARY,
                          }
                        : {
                            color: C_PRIMARY,
                            borderColor: "#d1d5db",
                            background: "white",
                          }
                    }
                  >
                    <span>{f.label}</span>
                    <span
                      className="rounded-full px-1.5 text-[10px] tabular-nums"
                      style={
                        active
                          ? { background: "rgba(255,255,255,0.2)" }
                          : { background: "#eef2f7" }
                      }
                    >
                      {f.count}
                    </span>
                  </button>
                );
              })}
              {/* Selected sources that aren't in facets (e.g. result for that
                  source is now zero) — keep them visible as a "stuck" toggle
                  so the user understands why results are empty. */}
              {filters.sources
                .filter((s) => !facetSources.some((f) => f.label === s))
                .map((label) => (
                  <button
                    key={label}
                    type="button"
                    onClick={() => toggleSourceImmediate(label)}
                    aria-pressed
                    className="text-xs font-semibold rounded-full px-3 py-1 border transition inline-flex items-center gap-1.5"
                    style={{
                      background: C_PRIMARY,
                      color: "white",
                      borderColor: C_PRIMARY,
                    }}
                  >
                    <span>{label}</span>
                    <span
                      className="rounded-full px-1.5 text-[10px] tabular-nums"
                      style={{ background: "rgba(255,255,255,0.2)" }}
                    >
                      0
                    </span>
                  </button>
                ))}
            </div>
          </div>
        ) : null}

        </div>

        <div className="flex items-center justify-end gap-2 mt-4">
          <button
            type="button"
            onClick={clearFilters}
            className="tap-44 text-sm font-semibold rounded-md px-3 py-1.5 border border-gray-300 text-gray-700 hover:bg-gray-50"
          >
            ניקוי
          </button>
          <button
            type="button"
            onClick={applyFilters}
            className="tap-44 text-sm font-semibold rounded-md px-4 py-1.5 text-white"
            style={{ background: C_PRIMARY }}
          >
            סינון
          </button>
        </div>
      </div>

      {/* Admin-configured extra filters (additive). Hidden when none set. */}
      <div className="mf-collapse">
      {extraFilterFields.length > 0 ? (
        <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 mb-6">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {extraFilterFields.map((f) => {
              const v = userFiltersDraft[f.key];
              const fid = fieldDomId(f.key);
              if (f.control === "text") {
                return (
                  <div key={f.key}>
                    <label htmlFor={fid} className="block text-xs font-semibold text-gray-600 mb-1">{f.label}</label>
                    <input id={fid} type="text" value={typeof v === "string" ? v : ""}
                      onChange={(e) => setUf(f.key, e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") applyUserFilters(); }}
                      className="w-full border border-border-control rounded-md px-3 py-2 text-sm" />
                  </div>
                );
              }
              if (f.control === "select") {
                return (
                  <div key={f.key}>
                    <label htmlFor={fid} className="block text-xs font-semibold text-gray-600 mb-1">{f.label}</label>
                    <select id={fid} value={typeof v === "string" ? v : ""}
                      onChange={(e) => setUf(f.key, e.target.value)}
                      className="w-full border border-border-control rounded-md px-2 py-2 text-sm bg-white">
                      <option value="">הכל</option>
                      {(gFilterOptions[f.key] || []).map((o) => (<option key={o} value={o}>{gOptionLabel(o)}</option>))}
                    </select>
                  </div>
                );
              }
              if (f.control === "number") {
                const r = (typeof v === "object" ? v : {}) as { min?: number; max?: number };
                return (
                  <div key={f.key}>
                    <span className="block text-xs font-semibold text-gray-600 mb-1">{f.label}</span>
                    <div className="flex items-center gap-1.5">
                      <input id={`${fid}-min`} aria-label={`${f.label} — מ-`} type="number" placeholder="מ-" value={r.min ?? ""} dir="ltr"
                        onChange={(e) => setUf(f.key, { ...r, min: e.target.value === "" ? undefined : Number(e.target.value) })}
                        className="w-full border border-border-control rounded-md px-2 py-2 text-sm" />
                      <span className="text-gray-600" aria-hidden="true">–</span>
                      <input id={`${fid}-max`} aria-label={`${f.label} — עד`} type="number" placeholder="עד" value={r.max ?? ""} dir="ltr"
                        onChange={(e) => setUf(f.key, { ...r, max: e.target.value === "" ? undefined : Number(e.target.value) })}
                        className="w-full border border-border-control rounded-md px-2 py-2 text-sm" />
                    </div>
                  </div>
                );
              }
              const r = (typeof v === "object" ? v : {}) as { from?: string; to?: string };
              return (
                <div key={f.key}>
                  <span className="block text-xs font-semibold text-gray-600 mb-1">{f.label}</span>
                  <div className="flex items-center gap-1.5">
                    <input id={`${fid}-from`} aria-label={`${f.label} — מתאריך`} type="date" value={r.from ?? ""} dir="ltr"
                      onChange={(e) => setUf(f.key, { ...r, from: e.target.value || undefined })}
                      className="w-full border border-border-control rounded-md px-2 py-2 text-sm" />
                    <span className="text-gray-600" aria-hidden="true">–</span>
                    <input id={`${fid}-to`} aria-label={`${f.label} — עד תאריך`} type="date" value={r.to ?? ""} dir="ltr"
                      onChange={(e) => setUf(f.key, { ...r, to: e.target.value || undefined })}
                      className="w-full border border-border-control rounded-md px-2 py-2 text-sm" />
                  </div>
                </div>
              );
            })}
          </div>
          <div className="flex items-center justify-end gap-2 mt-4">
            <button type="button" onClick={clearUserFilters}
              className="tap-44 text-sm font-semibold rounded-md px-3 py-1.5 border border-gray-300 text-gray-700 hover:bg-gray-50">ניקוי</button>
            <button type="button" onClick={applyUserFilters}
              className="tap-44 text-sm font-semibold rounded-md px-4 py-1.5 text-white" style={{ background: C_PRIMARY }}>סינון</button>
          </div>
        </div>
      ) : null}

      </div>
      </MobileFilters>

      {/* Results header */}
      <div className="flex items-center justify-between mb-3 text-sm text-gray-600">
        {/* Filtering swaps the list without moving focus, so the count is
            the only signal anything happened — announce it (WCAG 4.1.3). */}
        <div role="status" aria-atomic="true">
          {loading ? (
            <span>
              {warming
                ? "מאגר ההנחיות נטען מהמקור — זה עשוי לקחת כדקה לאחר עדכון גרסה."
                : "בטעינה…"}
            </span>
          ) : error ? (
            <span className="text-red-800">{error}</span>
          ) : (
            <span>
              {total === 0
                ? "לא נמצאו הנחיות התואמות את הסינון"
                : heldBack
                  ? openRangeText(total, "הנחיות")
                  : `מציג הנחיות ${pageStart}–${pageEnd} מתוך ${total}`}
            </span>
          )}
        </div>
        {extraSortFields.length > 0 ? (
          <div className="flex items-center gap-2 shrink-0">
            <label htmlFor="gd-1" className="text-xs text-gray-600">סדר:</label>
            <select id="gd-1"
              value={configSort ? configSort.key : ""}
              onChange={(e) => {
                const val = e.target.value;
                setConfigSort(val ? { key: val, dir: "desc" } : null);
                navigate(filters, 0);
              }}
              className="border border-border-control rounded-md px-2 py-1 text-xs bg-white"
            >
              <option value="">ברירת מחדל</option>
              {extraSortFields.map((s) => (
                <option key={s.key} value={s.key}>{s.label}</option>
              ))}
            </select>
            {configSort ? (
              <button type="button"
                onClick={() => setConfigSort((c) => (c ? { ...c, dir: c.dir === "desc" ? "asc" : "desc" } : c))}
                className="border border-border-control rounded-md px-2 py-1 text-xs bg-white hover:bg-gray-50">
                {configSort.dir === "desc" ? "יורד ↓" : "עולה ↑"}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Cards grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {loading
          ? Array.from({ length: 6 }).map((_, i) => <SkeletonCard key={i} />)
          : data?.items.map((doc, i) => (
              <GuidelineCard
                key={doc.id}
                doc={doc}
                snippet={data.snippets?.[i]}
                query={filters.q}
                relevance={data.relevance?.[i]}
                displayFields={extraDisplayFields}
              />
            ))}
      </div>

      {/* Pagination */}
      {!loading && data && heldBack ? (
        <SignInNotice />
      ) : !loading && total > PAGE_SIZE ? (
        <div className="flex items-center justify-center gap-3 mt-8">
          <button
            type="button"
            disabled={!canPrev}
            onClick={() => navigate(filters, Math.max(0, skip - PAGE_SIZE))}
            className="text-sm font-semibold rounded-md px-4 py-2 border disabled:opacity-40 disabled:cursor-not-allowed"
            style={{ color: C_PRIMARY, borderColor: C_PRIMARY }}
          >
            הקודם
          </button>
          <span className="text-sm text-gray-600">
            עמוד {Math.floor(skip / PAGE_SIZE) + 1} מתוך{" "}
            {Math.max(1, Math.ceil(total / PAGE_SIZE))}
          </span>
          <button
            type="button"
            disabled={!canNext}
            onClick={() => navigate(filters, skip + PAGE_SIZE)}
            className="text-sm font-semibold rounded-md px-4 py-2 text-white disabled:opacity-40 disabled:cursor-not-allowed"
            style={{ background: C_PRIMARY }}
          >
            הבא
          </button>
        </div>
      ) : null}

      <p className="text-xs text-gray-700 mt-8 leading-relaxed">
        המידע נשאב מ-over.org.il ומוצג כמות שהוא, ללא עיבוד נוסף. הקישורים מובילים
        לקובץ ה-PDF המקורי כפי שפורסם.
      </p>
    </div>
  );
}
