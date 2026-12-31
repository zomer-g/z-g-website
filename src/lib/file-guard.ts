/**
 * Guard for the PDF proxies (/api/{rulings,guidelines,class-actions}/documents/[id]/file).
 *
 * On 23-24 December 2026 the PDFs were pulled in bulk, tens of thousands of
 * requests an hour spread over thousands of addresses. The limit of 30 a
 * minute per address never fired, and the site's TAG-IT quota ran out, so
 * real visitors could not open a PDF either.
 *
 * So the budget here is shared by everyone who has not been checked:
 *
 *  - Clients the bot guard refuses (user agent, blocked network) get 403.
 *  - Up to FILE_OPEN_PER_HOUR files an hour in total, and
 *    FILE_OPEN_PER_NETWORK from one /24 (/48 for IPv6), open with no check.
 *  - Past that, the visitor gets a short "are you human" page. Passing it
 *    sets a signed cookie, good for 12 hours and PASS_PER_HOUR files an hour.
 *
 * The check is Cloudflare Turnstile when TURNSTILE_SITE_KEY and
 * TURNSTILE_SECRET_KEY are both set. Without them it is a button and a signed
 * form, which stops clients that only fetch URLs but not a scripted browser.
 *
 * No exemption for search engines: robots.txt keeps them out of /api/, and a
 * user agent is easily faked. FILE_GUARD = enforce (default) | log | off.
 * In-memory and per-process, like rate-limit.ts.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { guardConfig, isRefusedClient, networksOf, type GuardConfig } from "@/lib/bot-guard";
import { getClientIp, rateLimit } from "@/lib/rate-limit";
import { isAdminViewer } from "@/lib/admin-viewer";
import { HUMAN_CHECK_DONE_PATH } from "@/lib/human-check";

const HOUR = 3_600_000;
const SUMMARY_EVERY = 10 * 60_000;
export const PASS_COOKIE = "file_pass";
const PASS_TTL_MS = 12 * HOUR;
const FORM_TTL_MS = 15 * 60_000;
export const PASS_PER_HOUR = 60;
const PASSES_PER_NETWORK = 20;

type Mode = "enforce" | "log" | "off";

export interface FileGuardConfig {
  mode: Mode;
  openPerHour: number;
  openPerNetwork: number;
}

function intEnv(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return v && Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function readFileGuardConfig(
  env: Record<string, string | undefined> = process.env,
): FileGuardConfig {
  const mode = (env.FILE_GUARD ?? "enforce").toLowerCase();
  return {
    mode: mode === "log" || mode === "off" ? mode : "enforce",
    openPerHour: intEnv(env.FILE_OPEN_PER_HOUR, 200),
    openPerNetwork: intEnv(env.FILE_OPEN_PER_NETWORK, 40),
  };
}

/** Turnstile is used only when both halves of the key are set. */
export function turnstileKeys(): { site: string; secret: string } | null {
  const site = process.env.TURNSTILE_SITE_KEY;
  const secret = process.env.TURNSTILE_SECRET_KEY;
  return site && secret ? { site, secret } : null;
}

/* ---------- signed values ---------- */

function secret(): string {
  const s = process.env.NEXTAUTH_SECRET || process.env.AUTH_SECRET;
  if (s) return s;
  if (process.env.NODE_ENV === "production") {
    throw new Error("NEXTAUTH_SECRET/AUTH_SECRET must be set in production");
  }
  return "dev-secret-do-not-use";
}

/** `purpose` is signed too, so a form token can never be used as a pass. */
function sign(purpose: "pass" | "form", payload: string): string {
  const mac = createHmac("sha256", secret()).update(`file-guard:${purpose}:${payload}`);
  return `${payload}.${mac.digest("base64url")}`;
}

function verify(purpose: "pass" | "form", value: string | undefined): string | null {
  if (!value || value.length > 300) return null;
  const dot = value.lastIndexOf(".");
  if (dot < 1) return null;
  const payload = value.slice(0, dot);
  const a = Buffer.from(value);
  const b = Buffer.from(sign(purpose, payload));
  return a.length === b.length && timingSafeEqual(a, b) ? payload : null;
}

function networkOf(ip: string): string {
  return networksOf(ip)?.[0] ?? "unknown";
}

export function issuePass(now = Date.now()): string {
  return sign("pass", `${randomBytes(9).toString("base64url")}~${now + PASS_TTL_MS}`);
}

/** The pass's id when it is genuine and in date. */
export function readPass(value: string | undefined, now = Date.now()): string | null {
  const [id, exp] = (verify("pass", value) ?? "").split("~");
  return id && Number(exp) > now ? id : null;
}

export function issueFormToken(ip: string, now = Date.now()): string {
  return sign("form", `${networkOf(ip)}~${now + FORM_TTL_MS}`);
}

export function checkFormToken(value: string | undefined, ip: string, now = Date.now()): boolean {
  const [net, exp] = (verify("form", value) ?? "").split("~");
  return net === networkOf(ip) && Number(exp) > now;
}

/** Only our own file URLs, and the search overlay's end page, may be returned to after the check. */
export function safeFilePath(path: string | null | undefined): string | null {
  if (path === HUMAN_CHECK_DONE_PATH) return path;
  return path && /^\/api\/(rulings|guidelines|class-actions)\/documents\/\d{1,12}\/file(\?download=1)?$/.test(path)
    ? path
    : null;
}

/* ---------- state ---------- */

function freshState(now: number) {
  return {
    hourStart: now,
    open: 0,
    perNetwork: new Map<string, number>(),
    summaryStart: now,
    seen: { open: 0, pass: 0, checked: 0, refused: 0, limited: 0, passesIssued: 0 },
    networks: new Map<string, number>(),
  };
}
let state = freshState(Date.now());

/** Tests only. */
export function resetFileGuard(now = Date.now()): void {
  state = freshState(now);
}

/** One line every ten minutes, by network prefix, never a full address. */
function maybeSummarize(now: number, log: (line: string) => void): void {
  if (now - state.summaryStart < SUMMARY_EVERY) return;
  const s = state.seen;
  const total = s.open + s.pass + s.checked + s.refused + s.limited;
  if (total > 0) {
    const nets = [...state.networks].sort((a, b) => b[1] - a[1]).slice(0, 10);
    log(
      `[file-guard] ${Math.round((now - state.summaryStart) / 60_000)}m: ${total} file requests; ` +
        `open ${s.open}, with pass ${s.pass}, sent to check ${s.checked}, refused ${s.refused}, ` +
        `over pass limit ${s.limited}; passes issued ${s.passesIssued}; ` +
        `networks: ${nets.map(([k, v]) => `${v} ${k}`).join(" | ")}`,
    );
  }
  state.summaryStart = now;
  state.seen = freshState(now).seen;
  state.networks = new Map();
}

/* ---------- decision ---------- */

export type FileVerdict = "allow" | "check" | "refuse" | "limit";

export function decideFile(
  input: { ip: string; userAgent: string | null; pass: string | undefined; now?: number },
  config: FileGuardConfig,
  clients: GuardConfig,
  log: (line: string) => void = console.log,
): FileVerdict {
  if (config.mode === "off") return "allow";
  const now = input.now ?? Date.now();
  maybeSummarize(now, log);
  if (now - state.hourStart >= HOUR) {
    state.hourStart = now;
    state.open = 0;
    state.perNetwork = new Map();
  }
  const net = networkOf(input.ip);
  state.networks.set(net, (state.networks.get(net) ?? 0) + 1);

  let verdict: FileVerdict;
  const passId = readPass(input.pass, now);
  if (isRefusedClient(input.ip, input.userAgent, clients)) {
    state.seen.refused++;
    verdict = "refuse";
  } else if (passId) {
    const over = rateLimit(`file-pass:${passId}`, { limit: PASS_PER_HOUR, windowMs: HOUR });
    if (over) state.seen.limited++;
    else state.seen.pass++;
    verdict = over ? "limit" : "allow";
  } else {
    const used = state.perNetwork.get(net) ?? 0;
    if (state.open < config.openPerHour && used < config.openPerNetwork) {
      state.open++;
      state.perNetwork.set(net, used + 1);
      state.seen.open++;
      verdict = "allow";
    } else {
      state.seen.checked++;
      verdict = "check";
    }
  }
  return config.mode === "log" ? "allow" : verdict;
}

/**
 * Call first in a file route. Returns the response to send instead of the
 * file, or null when the file may be served.
 */
export async function guardFile(req: Request): Promise<NextResponse | null> {
  const ip = getClientIp(req);
  const verdict = decideFile(
    { ip, userAgent: req.headers.get("user-agent"), pass: cookieValue(req, PASS_COOKIE) },
    readFileGuardConfig(),
    guardConfig(),
  );
  // The session is read only when the file would not be served.
  if (verdict === "allow" || (await isAdminViewer())) return null;
  if (verdict === "refuse") {
    return new NextResponse("Forbidden", { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  if (verdict === "limit") return messagePage("נפתחו הרבה קבצים בשעה האחרונה. אפשר להמשיך בעוד זמן קצר.", 429);
  const url = new URL(req.url);
  const next = safeFilePath(url.pathname + (url.searchParams.get("download") === "1" ? "?download=1" : ""));
  if (!next) return messagePage("הקובץ לא נמצא.", 404);
  return checkPage(req, next);
}

export function cookieValue(req: { headers: Headers }, name: string): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/* ---------- the check ---------- */

/**
 * Verify a submitted check and issue a pass.
 * @returns the pass, or null when the check failed.
 */
export async function passCheck(ip: string, form: { token?: string; turnstile?: string }): Promise<string | null> {
  if (isRefusedClient(ip, "browser", guardConfig())) return null;
  if (!checkFormToken(form.token, ip)) return null;
  if (rateLimit(`file-pass-issue:${networkOf(ip)}`, { limit: PASSES_PER_NETWORK, windowMs: HOUR })) return null;
  const keys = turnstileKeys();
  if (keys) {
    if (!form.turnstile) return null;
    try {
      const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        body: new URLSearchParams({ secret: keys.secret, response: form.turnstile }),
        signal: AbortSignal.timeout(8_000),
      });
      const body = (await res.json()) as { success?: boolean; "error-codes"?: string[] };
      if (!body.success) {
        console.warn("[file-guard] turnstile refused:", (body["error-codes"] ?? []).join(","));
        return null;
      }
    } catch (err) {
      // Cloudflare unreachable: the visitor holds a signed form, so let them in
      // rather than close every PDF on the site.
      console.error("[file-guard] turnstile unreachable:", err);
    }
  }
  state.seen.passesIssued++;
  return issuePass();
}

export const PASS_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax",
  path: "/api/",
  maxAge: PASS_TTL_MS / 1000,
} as const;

/* ---------- pages ---------- */

function page(body: string, status: number, head = ""): NextResponse {
  const html = `<!doctype html>
<html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>פתיחת קובץ</title>
<style>body{font-family:Arial,sans-serif;background:#fff;color:#1f2937;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;text-align:center}
main{max-width:26rem;padding:1.5rem}h1{font-size:1.35rem;margin:0 0 .5rem}p{line-height:1.6;margin:0 0 1.25rem}
button{font:inherit;font-weight:700;background:#1f2937;color:#fff;border:0;border-radius:.4rem;padding:.75rem 2rem;cursor:pointer}
button:focus-visible{outline:3px solid #2563eb;outline-offset:3px}.cf-turnstile{margin-bottom:1rem;min-height:65px}</style>${head}</head>
<body><main>${body}</main></body></html>`;
  return new NextResponse(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}

export function messagePage(text: string, status: number): NextResponse {
  return page(`<h1>${text}</h1>`, status);
}

/** `next` must come from safeFilePath: it is written into the page as is. */
export function checkPage(req: Request, next: string, failed = false): NextResponse {
  const keys = turnstileKeys();
  // Set by src/proxy.ts; the page CSP allows only scripts that carry it.
  const raw = req.headers.get("x-nonce") ?? "";
  const nonce = /^[A-Za-z0-9+/=]+$/.test(raw) ? ` nonce="${raw}"` : "";
  const search = next === HUMAN_CHECK_DONE_PATH;
  const site = keys?.site.replace(/[^\w.-]/g, "");
  return page(
    `<h1>${search ? "רגע לפני שממשיכים בחיפוש" : "רגע לפני שהקובץ נפתח"}</h1>
<p>${failed ? "הבדיקה לא הצליחה. אפשר לנסות שוב." : search
      ? "כדי למנוע איסוף אוטומטי של הנתונים צריך אישור קצר. הוא תקף ל-12 שעות."
      : "יש כרגע עומס של הורדות אוטומטיות באתר, ולכן צריך אישור קצר. הוא תקף ל-12 שעות."}</p>
<form method="post" action="/api/file-check"><input type="hidden" name="next" value="${next}">
<input type="hidden" name="token" value="${issueFormToken(getClientIp(req))}">
${site ? `<div class="cf-turnstile" data-sitekey="${site}" data-callback="fileCheckDone"></div>` : ""}
<button type="submit">${search ? "המשך" : "פתיחת הקובץ"}</button></form>`,
    403,
    site
      ? `<script${nonce}>function fileCheckDone(){document.forms[0].submit()}</script>
<script${nonce} src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`
      : "",
  );
}
