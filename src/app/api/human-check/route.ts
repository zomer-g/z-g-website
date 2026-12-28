import type { NextRequest } from "next/server";
import { checkPage, messagePage } from "@/lib/file-guard";
import { HUMAN_CHECK_DONE_PATH } from "@/lib/human-check";
import { getClientIp, rateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/** The check that human-fetch.ts opens over a search page. Posts to /api/file-check. */
export async function GET(req: NextRequest) {
  if (rateLimit(`human-check:${getClientIp(req)}`, { limit: 20, windowMs: 60_000 })) {
    return messagePage("יותר מדי ניסיונות. אפשר לנסות שוב בעוד דקה.", 429);
  }
  return checkPage(req, HUMAN_CHECK_DONE_PATH);
}
