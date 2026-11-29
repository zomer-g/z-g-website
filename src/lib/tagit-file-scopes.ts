/**
 * Which TAG-IT documents the shared PDF proxy (/api/rulings/documents/[id]/file)
 * may serve.
 *
 * The proxy holds the site's TAG-IT key, which reaches more scopes than the
 * site shows. Without this check anyone could walk id=1..N and download every
 * document that key can see (security audit N2). A document is served only
 * when it belongs to one of the scopes below.
 *
 * Adding a page that links to the proxy = one entry here.
 */
import { prisma } from "@/lib/prisma";
import { getPageContent } from "@/lib/content";
import type { DefamationRulingsPageContent } from "@/types/content";
import { mirrorReady } from "@/lib/rulings-mirror";
import { fetchUpstreamRulingsPage, UpstreamError } from "@/lib/rulings-upstream";
import { COMPTROLLER_SCOPE, fetchComptrollerById } from "@/lib/comptroller-upstream";
import { MMM_SCOPE, fetchMmmById } from "@/lib/mmm-upstream";

export interface TagitFileScope {
  scopeId: number;
  /** The public pages whose "open PDF" links point at the proxy. */
  pages: string;
  /**
   * Page-content slugs whose `query.scope` can replace this scope id (see
   * readPageConfig in src/app/api/rulings/route.ts). A scope set there by an
   * admin is allowed too, so changing it in the site editor keeps its PDFs.
   */
  contentSlugs?: string[];
}

export const TAGIT_FILE_SCOPES: readonly TagitFileScope[] = [
  {
    scopeId: 4,
    pages: "/defamation-rulings, /rulings (defamation tab), /rulings/[id]",
    contentSlugs: ["defamation-rulings"],
  },
  {
    scopeId: 6,
    pages: "/foi-judgments, /foi-costs, /rulings (foi tab), /rulings/[id]",
    contentSlugs: ["foi-judgments", "foi-costs", "foi-rulings"],
  },
  {
    scopeId: 1,
    pages: "/drug-sentencing, /rulings/[id]",
    contentSlugs: ["drug-sentencing"],
  },
  { scopeId: COMPTROLLER_SCOPE, pages: "/comptroller-reports, /comptroller-reports/[id]" },
  { scopeId: MMM_SCOPE, pages: "/mmm, /mmm/[id]" },
];

const SCOPES_TTL_MS = 5 * 60_000;
let scopesCache: { ids: number[]; ts: number } | null = null;

/** Test hook: forget the cached scope list. */
export function resetFileScopesCache(): void {
  scopesCache = null;
}

/** The fixed scopes plus any admin override from page content. */
export async function allowedFileScopes(): Promise<number[]> {
  if (scopesCache && Date.now() - scopesCache.ts < SCOPES_TTL_MS) return scopesCache.ids;
  const ids = new Set(TAGIT_FILE_SCOPES.map((s) => s.scopeId));
  const slugs = TAGIT_FILE_SCOPES.flatMap((s) => s.contentSlugs ?? []);
  // getPageContent never throws: on a DB error it returns the defaults.
  const contents = await Promise.all(
    slugs.map((slug) => getPageContent<DefamationRulingsPageContent>(slug)),
  );
  for (const c of contents) {
    const n = Number((c as { query?: { scope?: unknown } } | null)?.query?.scope);
    if (Number.isInteger(n) && n > 0) ids.add(n);
  }
  const list = [...ids];
  scopesCache = { ids: list, ts: Date.now() };
  return list;
}

const UPSTREAM_CHECK_TIMEOUT_MS = 15_000;

/**
 * Does TAG-IT list doc `id` inside `scopeId`? Throws on infrastructure errors
 * (timeouts, 5xx, 401, no key). A 400/403/404 is permanent (e.g. a scope the
 * key cannot list) and counts as "not in this scope".
 */
async function upstreamHasDoc(scopeId: number, id: number): Promise<boolean> {
  try {
    return await upstreamHasDocRaw(scopeId, id);
  } catch (err) {
    if (err instanceof UpstreamError && [400, 403, 404].includes(err.status)) return false;
    throw err;
  }
}

async function upstreamHasDocRaw(scopeId: number, id: number): Promise<boolean> {
  const signal = AbortSignal.timeout(UPSTREAM_CHECK_TIMEOUT_MS);
  if (scopeId === COMPTROLLER_SCOPE) return (await fetchComptrollerById(id, signal))?.id === id;
  if (scopeId === MMM_SCOPE) return (await fetchMmmById(id, signal))?.id === id;
  const res = await fetchUpstreamRulingsPage({
    scopeId,
    page: 1,
    size: 1,
    filterJson: JSON.stringify({ field: "meta.id", op: "eq", value: id }),
    timeoutMs: UPSTREAM_CHECK_TIMEOUT_MS,
    signal,
  });
  if (!res) throw new Error("TAG-IT API key not configured");
  return res.items.some((it) => Number(it.id) === id);
}

export type FileScopeVerdict = "allowed" | "denied" | "unavailable";

/**
 * Is doc `id` in a scope the site shows?
 *
 *  1. One indexed lookup in the tagit_docs mirror (doc_id, scope_id IN allowed).
 *  2. A mirror miss is final only for scopes whose mirror is complete; the
 *     other allowed scopes (not mirrored, e.g. 14, or not synced yet) are
 *     asked upstream with a scope-filtered by-id query.
 *  3. If the DB lookup throws, every allowed scope is asked upstream.
 *
 * "unavailable" = nothing confirmed the doc and at least one check failed:
 * the caller answers 503 and never serves the file on that.
 */
export async function checkFileScope(id: number): Promise<FileScopeVerdict> {
  const allowed = await allowedFileScopes();
  let askUpstream = allowed;
  try {
    const hit = await prisma.tagitDoc.findFirst({
      where: { docId: id, scopeId: { in: allowed } },
      select: { scopeId: true },
    });
    if (hit) return "allowed";
    const ready = await Promise.all(allowed.map((s) => mirrorReady(s)));
    askUpstream = allowed.filter((_, i) => !ready[i]);
  } catch (err) {
    console.error("tagit file scope: mirror lookup failed, asking TAG-IT:", err);
  }
  if (askUpstream.length === 0) return "denied";

  const results = await Promise.allSettled(askUpstream.map((s) => upstreamHasDoc(s, id)));
  if (results.some((r) => r.status === "fulfilled" && r.value)) return "allowed";
  if (results.some((r) => r.status === "rejected")) {
    const first = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    console.error("tagit file scope: upstream check failed:", first.reason);
    return "unavailable";
  }
  return "denied";
}
