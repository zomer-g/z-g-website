import { getHeapStatistics } from "node:v8";

/**
 * Byte budgets for the in-process corpus caches.
 *
 * The caches used to be bounded by entry COUNT only, with counts picked for a
 * 512 MB container. On xhostd the heap is capped by WEB_HEAP_MB (launch.sh),
 * and between 2026-12-11 and 2026-12-17 the web process died of "JavaScript
 * heap out of memory" 16 times, every 6–10 hours: ordinary browsing filled
 * the caches toward their entry caps, and the caps together held more than
 * the heap. Each crash took the site down for ~30 s (the monitor's 502s).
 *
 * Each cache now also has a byte budget, a fixed share of the heap limit, so
 * the caches together stay well under it whatever the cap is set to.
 */

/** Share of the V8 heap limit one cache may hold (0–1). */
export function heapShareBytes(fraction: number): number {
  return Math.floor(getHeapStatistics().heap_size_limit * fraction);
}

const SAMPLE = 64;
// A parsed JS object is several times its JSON text: two bytes per char for
// Hebrew strings, plus object and property overhead. An estimate on purpose,
// cheap enough to run on every cache fill.
const BYTES_PER_JSON_CHAR = 3;

/** Rough in-memory size of an array of plain JSON-like items. */
export function estimateBytes(items: readonly unknown[]): number {
  const n = items.length;
  if (n === 0) return 0;
  const step = Math.max(1, Math.floor(n / SAMPLE));
  let chars = 0;
  let sampled = 0;
  for (let i = 0; i < n && sampled < SAMPLE; i += step) {
    chars += JSON.stringify(items[i] ?? null).length;
    sampled++;
  }
  return Math.ceil((chars / sampled) * n * BYTES_PER_JSON_CHAR);
}

/**
 * Evict least-recently-used entries (the map's insertion order, which the
 * caches keep as LRU) until both limits hold. The newest entry always stays,
 * even if it alone is over budget: the request that just paid for it is
 * about to use it.
 */
export function evictToBudget<V extends { bytes: number }>(
  map: Map<string, V>,
  maxBytes: number,
  maxEntries: number,
): void {
  let total = 0;
  for (const v of map.values()) total += v.bytes;
  while (map.size > 1 && (map.size > maxEntries || total > maxBytes)) {
    const oldest = map.keys().next().value as string;
    total -= map.get(oldest)!.bytes;
    map.delete(oldest);
  }
}

/** Total estimated bytes held by a cache. */
export function totalBytes<V extends { bytes: number }>(map: Map<string, V>): number {
  let total = 0;
  for (const v of map.values()) total += v.bytes;
  return total;
}
