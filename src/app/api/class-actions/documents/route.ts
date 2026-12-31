import { guardData } from "@/lib/data-guard";
import { withListLimit } from "@/lib/list-limit";
import { NextRequest, NextResponse } from "next/server";
import type {
  ClassActionDocument,
  ClassActionCase,
  CasesListResponse,
} from "@/types/class-action";
import {
  getCached,
  getStale,
  runSingleFlight,
  setCached,
} from "@/lib/class-actions-cache";
import { getPageContent } from "@/lib/content";
import type { ClassActionsPageContent } from "@/types/content";
import type {
  FilterExpression,
  RulingsFilterField,
  RulingsSortField,
  SortDir,
} from "@/types/ruling-filter";
import { VALID_FILTER_CONTROLS } from "@/types/ruling-filter";
import { evaluateFilter } from "@/lib/rulings-filter-eval";
import type { UpstreamRulingItem } from "@/lib/rulings-upstream";
import {
  parseUserFilters,
  applyUserFilters,
  computeSelectOptions,
  sortByConfiguredField,
} from "@/lib/rulings-user-filters";
import {
  fetchAllUpstreamClassActions,
  stripClassActionUrls,
} from "@/lib/class-actions-upstream";

const UPSTREAM_PARAMS = ["date_from", "date_to", "court", "is_appeal", "case_number"] as const;

const DEFAULT_TTL_MINUTES = 60;
const MIN_TTL_MINUTES = 1;
const MAX_TTL_MINUTES = 1440;

function buildCacheKey(params: URLSearchParams): string {
  const out = new URLSearchParams();
  for (const k of UPSTREAM_PARAMS) {
    const v = params.get(k);
    if (v != null && v !== "") out.set(k, v);
  }
  return out.toString();
}

function buildUpstreamFilters(params: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of UPSTREAM_PARAMS) {
    const v = params.get(k);
    if (v != null && v !== "") out[k] = v;
  }
  return out;
}

interface CAConfig {
  ttlMs: number;
  customQuery: FilterExpression | null;
  filterFields: RulingsFilterField[];
  sortFields: RulingsSortField[];
  displayFields: string[];
}

async function readConfig(): Promise<CAConfig> {
  try {
    const content = await getPageContent<ClassActionsPageContent>("class-actions");
    const raw = Number(content?.cacheTtlMinutes);
    const ttlMs = Number.isFinite(raw)
      ? Math.max(MIN_TTL_MINUTES, Math.min(MAX_TTL_MINUTES, raw)) * 60_000
      : DEFAULT_TTL_MINUTES * 60_000;
    const q = content?.query;
    const customQuery =
      q && typeof q === "object" ? (q.customQuery ?? null) : null;
    const filterFields =
      q && Array.isArray(q.filterFields)
        ? q.filterFields.filter(
            (f): f is RulingsFilterField =>
              !!f &&
              typeof f.key === "string" &&
              f.key.trim() !== "" &&
              VALID_FILTER_CONTROLS.includes(f.control),
          )
        : [];
    const sortFields =
      q && Array.isArray(q.sortFields)
        ? q.sortFields.filter(
            (s): s is RulingsSortField =>
              !!s && typeof s.key === "string" && s.key.trim() !== "",
          )
        : [];
    const displayFields =
      q && Array.isArray(q.displayFields)
        ? q.displayFields.map((s) => String(s).trim()).filter(Boolean)
        : [];
    return { ttlMs, customQuery, filterFields, sortFields, displayFields };
  } catch {
    return {
      ttlMs: DEFAULT_TTL_MINUTES * 60_000,
      customQuery: null,
      filterFields: [],
      sortFields: [],
      displayFields: [],
    };
  }
}

// Apply the admin's base FilterExpression on the flat class-action docs.
// Class-action fields are top-level (case_name, claim_amount, …) so a filter
// uses bare keys like {"field":"claim_amount","op":"gt","value":1000000}.
function applyAdminQuery(
  items: ClassActionDocument[],
  customQuery: FilterExpression | null,
): ClassActionDocument[] {
  if (!customQuery) return items;
  return items.filter((it) =>
    evaluateFilter(it as unknown as UpstreamRulingItem, customQuery),
  );
}

function clampInt(v: string | null, min: number, fallback: number): number {
  if (v == null) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.floor(n)) : fallback;
}

function norm(s: string | null | undefined): string {
  if (!s) return "";
  return s
    .toLocaleLowerCase("he-IL")
    .normalize("NFKD")
    .replace(/[֑-ׇ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function applyPostFilters(items: ClassActionDocument[], params: URLSearchParams): ClassActionDocument[] {
  const q = norm(params.get("q"));
  const isAttachment = params.get("is_attachment");
  const claimMinRaw = params.get("claim_min");
  const claimMaxRaw = params.get("claim_max");
  const claimMin = claimMinRaw != null && claimMinRaw !== "" ? Number(claimMinRaw) : null;
  const claimMax = claimMaxRaw != null && claimMaxRaw !== "" ? Number(claimMaxRaw) : null;

  if (!q && isAttachment == null && claimMin == null && claimMax == null) {
    return items;
  }

  return items.filter((it) => {
    if (isAttachment === "true" && !it.is_attachment) return false;
    if (isAttachment === "false" && it.is_attachment) return false;

    if (claimMin != null && Number.isFinite(claimMin) && (it.claim_amount ?? 0) < claimMin) return false;
    if (claimMax != null && Number.isFinite(claimMax) && (it.claim_amount ?? 0) > claimMax) return false;

    if (q) {
      const haystack = [
        it.case_name,
        it.case_number,
        it.class_definition,
        it.legal_question,
        it.requested_aid,
        it.document_title,
      ]
        .map(norm)
        .join(" \n ");
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

function pickFirstNonEmpty<K extends keyof ClassActionDocument>(
  docs: ClassActionDocument[],
  key: K,
): ClassActionDocument[K] {
  for (const d of docs) {
    const v = d[key];
    if (v !== null && v !== undefined && v !== "") return v;
  }
  return docs[0][key];
}

function groupByCase(docs: ClassActionDocument[]): ClassActionCase[] {
  // Documents with no case_number get their own bucket per id (so they don't all collapse into one).
  const groups = new Map<string, ClassActionDocument[]>();
  for (const d of docs) {
    const key = d.case_number?.trim() ? d.case_number.trim() : `__no_case__${d.id}`;
    const arr = groups.get(key);
    if (arr) arr.push(d);
    else groups.set(key, [d]);
  }

  const cases: ClassActionCase[] = [];
  for (const [, docsInCase] of groups) {
    // Sort docs inside each case: primary docs before attachments, then newest date first.
    docsInCase.sort((a, b) => {
      if (a.is_attachment !== b.is_attachment) return a.is_attachment ? 1 : -1;
      const da = a.document_date ?? "";
      const db = b.document_date ?? "";
      if (db < da) return -1;
      if (db > da) return 1;
      return 0;
    });

    const latest = docsInCase.reduce<string>((acc, d) => {
      const dd = d.document_date ?? "";
      return dd > acc ? dd : acc;
    }, "");

    cases.push({
      case_number: pickFirstNonEmpty(docsInCase, "case_number") as string,
      case_name: pickFirstNonEmpty(docsInCase, "case_name") as string,
      court_name: pickFirstNonEmpty(docsInCase, "court_name") as string,
      case_open_date: pickFirstNonEmpty(docsInCase, "case_open_date") as string,
      claim_amount: pickFirstNonEmpty(docsInCase, "claim_amount") as number,
      is_appeal: docsInCase[0].is_appeal,
      class_definition: pickFirstNonEmpty(docsInCase, "class_definition") as string,
      legal_question: pickFirstNonEmpty(docsInCase, "legal_question") as string,
      requested_aid: pickFirstNonEmpty(docsInCase, "requested_aid") as string,
      latest_document_date: latest,
      documents: docsInCase,
    });
  }

  return cases;
}

export type SortOrder =
  | "date_desc"
  | "date_asc"
  | "amount_desc"
  | "amount_asc"
  | "case_name_asc"
  | "case_name_desc";

const VALID_SORTS: ReadonlySet<SortOrder> = new Set([
  "date_desc",
  "date_asc",
  "amount_desc",
  "amount_asc",
  "case_name_asc",
  "case_name_desc",
]);

function sortCases(cases: ClassActionCase[], order: SortOrder): ClassActionCase[] {
  const arr = [...cases];
  switch (order) {
    case "date_asc":
      arr.sort((a, b) =>
        (a.latest_document_date || "").localeCompare(b.latest_document_date || ""),
      );
      break;
    case "amount_desc":
      // Cases with claim_amount = 0 ("not specified") drop to the bottom.
      arr.sort((a, b) => {
        const ax = a.claim_amount > 0 ? a.claim_amount : -Infinity;
        const bx = b.claim_amount > 0 ? b.claim_amount : -Infinity;
        return bx - ax;
      });
      break;
    case "amount_asc":
      arr.sort((a, b) => {
        const ax = a.claim_amount > 0 ? a.claim_amount : Infinity;
        const bx = b.claim_amount > 0 ? b.claim_amount : Infinity;
        return ax - bx;
      });
      break;
    case "case_name_asc":
      arr.sort((a, b) => (a.case_name || "").localeCompare(b.case_name || "", "he"));
      break;
    case "case_name_desc":
      arr.sort((a, b) => (b.case_name || "").localeCompare(a.case_name || "", "he"));
      break;
    case "date_desc":
    default:
      arr.sort((a, b) =>
        (b.latest_document_date || "").localeCompare(a.latest_document_date || ""),
      );
  }
  return arr;
}

async function list(req: NextRequest) {
  // Every distinct filter combination is a fresh cache key, so varying the
  // params forces unbounded upstream query storms. Throttle per IP first.
  const { rateLimit, getClientIp } = await import("@/lib/rate-limit");
  const limited = rateLimit(`class-actions-documents:${getClientIp(req)}`, {
    limit: 30,
    windowMs: 60_000,
  });
  if (limited) return limited;
  const guarded = await guardData(req);
  if (guarded) return guarded;

  const apiKey = process.env.CLASS_ACTION_API_KEY;
  if (!apiKey) {
    return NextResponse.json({ error: "API not configured" }, { status: 503 });
  }

  const params = req.nextUrl.searchParams;
  const skip = clampInt(params.get("skip"), 0, 0);
  const limit = Math.min(100, Math.max(1, clampInt(params.get("limit"), 1, 20)));

  const cacheKey = buildCacheKey(params);
  let allItems = getCached(cacheKey);
  let cacheStatus = allItems ? "HIT" : "MISS";

  // Admin config (cache TTL + base FilterExpression). Read once per request.
  const config = await readConfig();

  if (!allItems) {
    // One crawl per key, shared by every concurrent caller. A miss pulls the
    // whole corpus, and without this each visitor started their own — the
    // 2026-08-10 logs show the same pages fetched twice within seconds,
    // against a TAG-IT box already at 96% of its memory ceiling.
    let rawItems: Awaited<ReturnType<typeof fetchAllUpstreamClassActions>> = null;
    let failed = false;
    try {
      rawItems = await runSingleFlight(cacheKey, () =>
        fetchAllUpstreamClassActions({ filters: buildUpstreamFilters(params) }),
      );
    } catch (err) {
      console.error("class-actions proxy error:", err);
      failed = true;
    }

    if (!failed && rawItems !== null) {
      const cleanedItems = stripClassActionUrls(rawItems);
      setCached(cacheKey, cleanedItems, config.ttlMs);
      allItems = cleanedItems;
      cacheStatus = "MISS";
    } else {
      // Upstream is unavailable. Rather than an error page, serve the last
      // copy we hold — this page has no local mirror to fall back on, and
      // filings do not change minute to minute. TAG-IT restarts itself for
      // ~1 minute whenever its OCR queue hits its memory ceiling.
      const stale = getStale(cacheKey);
      if (!stale) {
        return NextResponse.json({ error: "Upstream fetch failed" }, { status: 502 });
      }
      console.warn(
        `class-actions: upstream unavailable — serving cache ${Math.round(stale.ageMs / 1000)}s old`,
      );
      allItems = stale.items;
      cacheStatus = `STALE-${Math.round(stale.ageMs / 1000)}s`;
    }
  }

  // Admin base filter → dashboard's native filters → admin-configured user
  // filters (additive, all default to no-op when unset).
  const adminFiltered = applyAdminQuery(allItems, config.customQuery);
  const nativeFiltered = applyPostFilters(adminFiltered, params);
  const userFilters = parseUserFilters(params.get("userFilters"));
  const docFiltered = applyUserFilters(
    nativeFiltered as unknown as Array<Record<string, unknown>>,
    config.filterFields,
    userFilters,
  ) as unknown as ClassActionDocument[];

  const grouped = groupByCase(docFiltered);

  // Sorting: an admin-configured sort field (sort=<fieldKey> + dir) takes
  // precedence; otherwise the dashboard's native SortOrder.
  const sortParam = params.get("sort");
  const sortFieldKeys = new Set(config.sortFields.map((s) => s.key));
  let cases: ClassActionCase[];
  if (sortParam && sortFieldKeys.has(sortParam)) {
    const dir: SortDir = params.get("dir") === "asc" ? "asc" : "desc";
    cases = sortByConfiguredField(
      grouped as unknown as Array<Record<string, unknown>>,
      sortParam,
      dir,
    ) as unknown as ClassActionCase[];
  } else {
    const sortOrder: SortOrder =
      sortParam && VALID_SORTS.has(sortParam as SortOrder)
        ? (sortParam as SortOrder)
        : "date_desc";
    cases = sortCases(grouped, sortOrder);
  }

  const page = cases.slice(skip, skip + limit);

  // Select options computed from the admin+native filtered set so the choices
  // stay stable as the user narrows down.
  const filterOptions = computeSelectOptions(
    nativeFiltered as unknown as Array<Record<string, unknown>>,
    config.filterFields,
  );

  const body: CasesListResponse & {
    filterFields: RulingsFilterField[];
    sortFields: RulingsSortField[];
    displayFields: string[];
    filterOptions: Record<string, string[]>;
  } = {
    total: cases.length,
    skip,
    limit,
    cases: page,
    filterFields: config.filterFields,
    sortFields: config.sortFields,
    displayFields: config.displayFields,
    filterOptions,
  };

  return NextResponse.json(body, {
    headers: {
      "Cache-Control": "private, no-store",
      "X-Cache": cacheStatus,
    },
  });
}

export const GET = withListLimit(list);
