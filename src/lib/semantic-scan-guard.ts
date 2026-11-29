/**
 * Guards the full-table embedding scans (guidelines, FOI guide). Each scan
 * reads every chunk's 1536-float JSON vector from Postgres, so a handful at
 * once pins the CPU and the DB pool. Until the vectors move to pgvector:
 *  - results are cached per query vector, so paging through results or a
 *    repeated query does not rescan;
 *  - identical scans already running are shared (single-flight);
 *  - at most MAX_CONCURRENT scans run at a time across the process; the rest
 *    wait their turn.
 */
const MAX_CONCURRENT = 2;
const CACHE_MAX = 50;
const CACHE_TTL_MS = 10 * 60 * 1000;

let running = 0;
const waiters: Array<() => void> = [];

async function acquire() {
  if (running < MAX_CONCURRENT) {
    running++;
    return;
  }
  await new Promise<void>((resolve) => waiters.push(resolve));
  running++;
}

function release() {
  running--;
  const next = waiters.shift();
  if (next) next();
}

const cache = new Map<string, { value: unknown; ts: number }>();
const inFlight = new Map<string, Promise<unknown>>();

/** Stable key for a query vector plus the scan's other arguments. */
export function scanKey(name: string, vector: number[], ...rest: unknown[]): string {
  // FNV-1a over the float bits: cheap and collision-safe enough for a cache.
  let h = 0x811c9dc5;
  const view = new DataView(new Float64Array(vector).buffer);
  for (let i = 0; i < view.byteLength; i += 4) {
    h ^= view.getUint32(i, true);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${name}:${vector.length}:${h.toString(16)}:${JSON.stringify(rest)}`;
}

export async function guardedScan<T>(key: string, scan: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < CACHE_TTL_MS) {
    cache.delete(key);
    cache.set(key, hit);
    return hit.value as T;
  }

  const existing = inFlight.get(key);
  if (existing) return existing as Promise<T>;

  const p = (async () => {
    await acquire();
    try {
      const value = await scan();
      cache.delete(key);
      cache.set(key, { value, ts: Date.now() });
      while (cache.size > CACHE_MAX) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      return value;
    } finally {
      release();
    }
  })().finally(() => inFlight.delete(key));

  inFlight.set(key, p);
  return p;
}
