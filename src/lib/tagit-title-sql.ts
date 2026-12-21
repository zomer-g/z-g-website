/**
 * The title of a mirrored TAG-IT document, as SQL.
 *
 * One fallback chain — ai.שם_התיק, then meta.case_name, then case_name, then
 * filename — matches what /rulings/[id] renders. It used to be written out in
 * four places and evaluated over tagit_docs.data on every query. Reading it
 * from the jsonb forces Postgres to de-TOAST the whole document (~27 KB on
 * average) for every row it scans, so the sitemap, related-rulings and
 * recent-rulings queries averaged 20 s each (pg_stat_statements, 2026-12-21)
 * and starved the connection pool.
 *
 * The value is now stored in tagit_docs.title when a document is upserted:
 *   NULL  → not computed yet (rows mirrored before the column existed)
 *   ''    → the document has no usable title
 *   text  → the title
 * scripts/backfill-tagit-titles.ts fills the NULLs. Until it finishes, the
 * predicates below fall back to the jsonb chain for NULL rows only, so no
 * document drops out of a sitemap or a list while the backfill runs.
 */

/** The fallback chain over a jsonb expression (a column or a parameter). */
export function titleFromJson(json: string): string {
  return `COALESCE(
  NULLIF(TRIM((${json})->'ai'->>'שם_התיק'), ''),
  NULLIF(TRIM((${json})->'meta'->>'case_name'), ''),
  NULLIF(TRIM((${json})->>'case_name'), ''),
  NULLIF(TRIM((${json})->>'filename'), '')
)`;
}

/** The stored value for a column: the title, or '' when there is none. */
export function storedTitle(json: string): string {
  return `COALESCE(${titleFromJson(json)}, '')`;
}

/** The title of a tagit_docs row, or NULL when it has none. */
export const TITLE_VALUE_SQL = `(CASE WHEN title IS NULL THEN ${titleFromJson("data")} ELSE NULLIF(title, '') END)`;

/** True when a tagit_docs row has a title. Cheap once the backfill is done. */
export const HAS_TITLE_SQL = `(title <> '' OR (title IS NULL AND ${titleFromJson("data")} IS NOT NULL))`;
