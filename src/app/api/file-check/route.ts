import { NextRequest, NextResponse } from "next/server";
import { getClientIp, rateLimit } from "@/lib/rate-limit";
import {
  PASS_COOKIE,
  PASS_COOKIE_OPTIONS,
  checkPage,
  messagePage,
  passCheck,
  safeFilePath,
} from "@/lib/file-guard";

/**
 * Receives the "are you human" form shown by src/lib/file-guard.ts, sets the
 * pass cookie and sends the visitor back to the file they asked for.
 */
export async function POST(req: NextRequest) {
  const ip = getClientIp(req);
  if (rateLimit(`file-check:${ip}`, { limit: 10, windowMs: 60_000 })) {
    return messagePage("יותר מדי ניסיונות. אפשר לנסות שוב בעוד דקה.", 429);
  }
  const form = await req.formData().catch(() => null);
  const text = (k: string) => {
    const v = form?.get(k);
    return typeof v === "string" ? v : undefined;
  };
  const next = safeFilePath(text("next"));
  if (!next) return messagePage("הקובץ לא נמצא.", 400);

  const pass = await passCheck(ip, { token: text("token"), turnstile: text("cf-turnstile-response") });
  if (!pass) return checkPage(req, next, true);

  // A relative Location: behind the proxy req.url carries the internal host.
  const res = new NextResponse(null, {
    status: 303,
    headers: { Location: next, "Cache-Control": "no-store" },
  });
  res.cookies.set(PASS_COOKIE, pass, PASS_COOKIE_OPTIONS);
  return res;
}
