import type {
  ClassActionDocument,
  UpstreamListResponse,
} from "@/types/class-action";

const UPSTREAM = "https://tag-it.biz/api/public/class-action/documents";
const PAGE_SIZE = 500;
// Without a timeout, a TAG-IT that accepts the connection but never answers
// holds the visitor for ~300s (undici's default) before any fallback runs.
const UPSTREAM_TIMEOUT_MS = 20_000;
// Concurrency for the bulk fetch. Kept low (2) so we never hold more than a
// couple of large page responses in memory at once — the fetch happens at
// most once per TTL, so the marginally slower refresh doesn't affect cached
// serving but meaningfully lowers the peak RSS that triggered 512MB OOMs.
const PARALLEL = 2;

export interface FetchAllOptions {
  filters?: Record<string, string | undefined>;
  signal?: AbortSignal;
  // Return just the first page — enough to infer a field schema without
  // pulling the whole corpus into memory (avoids 512MB OOM spikes).
  sampleOnly?: boolean;
}

export async function fetchAllUpstreamClassActions(
  opts: FetchAllOptions = {},
): Promise<ClassActionDocument[] | null> {
  const apiKey = process.env.CLASS_ACTION_API_KEY;
  if (!apiKey) return null;

  const filters = opts.filters || {};
  const buildUrl = (skip: number) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) {
      if (v != null && v !== "") p.set(k, String(v));
    }
    p.set("limit", String(PAGE_SIZE));
    p.set("skip", String(skip));
    return `${UPSTREAM}?${p.toString()}`;
  };

  const fetchOne = async (skip: number): Promise<UpstreamListResponse | null> => {
    const res = await fetch(buildUrl(skip), {
      headers: { "X-API-Key": apiKey, Accept: "application/json" },
      cache: "no-store",
      signal: opts.signal ?? AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return (await res.json()) as UpstreamListResponse;
  };

  const first = await fetchOne(0);
  if (!first) return null;
  const all: ClassActionDocument[] = [...(first.items || [])];
  if (opts.sampleOnly) return all;
  const total = Number(first.total) || all.length;
  if (all.length >= total) return all;

  // TAG-IT silently caps `limit` for some collections (class-action returns
  // ~200 per page even when we ask for 500). Advance offsets by the actual
  // page size we got, not the size we requested — otherwise we skip whole
  // ranges of items and return a truncated set.
  const actualPageSize = (first.items?.length ?? 0) || PAGE_SIZE;

  const offsets: number[] = [];
  for (let skip = actualPageSize; skip < total; skip += actualPageSize) offsets.push(skip);

  for (let i = 0; i < offsets.length; i += PARALLEL) {
    const batch = offsets.slice(i, i + PARALLEL);
    const pages = await Promise.all(batch.map(fetchOne));
    if (pages.some((p) => p === null)) return null;
    for (const page of pages) {
      if (page) all.push(...(page.items || []));
    }
  }

  return all;
}

export function stripClassActionUrls(items: ClassActionDocument[]): ClassActionDocument[] {
  return items.map((it) => {
    const rest = { ...(it as unknown as Record<string, unknown>) };
    delete rest.file_url;
    return rest as unknown as ClassActionDocument;
  });
}
