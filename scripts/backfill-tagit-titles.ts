/**
 * Fill tagit_docs.title for rows mirrored before the column existed.
 *
 * Run in the background by launch.sh after every deploy. Idempotent: it only
 * touches rows whose title is NULL, and new or re-synced rows get their title
 * at upsert, so after the first full pass each later run finds nothing to do
 * and exits in one query.
 *
 * It walks by primary key in small batches with a pause between them, and
 * holds a single connection, so it never competes with the site for the pool.
 * Each batch reads every document once (that is the cost being paid off) and
 * keeps the stored data untouched, so the update is an in-page one.
 */
import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import "dotenv/config";
import { storedTitle } from "../src/lib/tagit-title-sql";

const BATCH = 500;
const PAUSE_MS = 250;

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString, max: 1, query_timeout: 120_000 }),
  });

  let total = 0;
  const started = Date.now();
  try {
    for (;;) {
      const updated = await prisma.$executeRawUnsafe(
        `UPDATE tagit_docs t SET title = ${storedTitle("t.data")}
         FROM (SELECT scope_id, doc_id FROM tagit_docs
                WHERE title IS NULL
                ORDER BY scope_id, doc_id
                LIMIT ${BATCH}) b
         WHERE t.scope_id = b.scope_id AND t.doc_id = b.doc_id`,
      );
      total += updated;
      if (updated < BATCH) break;
      if (total % 10_000 < BATCH) {
        console.log(`[backfill-titles] ${total} rows so far`);
      }
      await new Promise((r) => setTimeout(r, PAUSE_MS));
    }
    console.log(
      `[backfill-titles] done: ${total} rows in ${Math.round((Date.now() - started) / 1000)}s`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error("[backfill-titles] failed:", err);
  process.exit(1);
});
