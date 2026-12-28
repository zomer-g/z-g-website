/**
 * Guard for the public data routes (searches, listings and single records
 * behind /rulings, /guidelines, /class-actions, /mmm, /comptroller-reports,
 * /conditional-arrangements and /sanegoria).
 *
 * The per-address limit in those routes stops one noisy client, not a pull
 * spread over thousands of addresses (see file-guard.ts for the one that
 * emptied the TAG-IT quota). This adds, in order:
 *
 *  - Clients the bot guard refuses (user agent, blocked network) get 403.
 *  - A visitor who passed the Cloudflare check holds the same signed cookie
 *    file-guard.ts issues, and gets DATA_PASS_PER_HOUR requests an hour.
 *  - A request that does not look like it came from a page of this site is
 *    sent to the check at once.
 *  - Everyone else shares DATA_OPEN_PER_HOUR requests an hour, and
 *    DATA_OPEN_PER_NETWORK from one /24 (/48 for IPv6). Past that: the check.
 *
 * "Sent to the check" is a 403 with the X-Human-Check header. In the browser,
 * human-fetch.ts sees it, shows the check over the page and repeats the
 * request. Real use is about 700 requests a week, so visitors rarely meet it.
 *
 * DATA_GUARD = enforce (default) | log | off. In-memory, one process, like
 * rate-limit.ts. Not used on /api/v1 and /api/mcp, which have their own limits.
 */
import { NextResponse } from "next/server";
import { guardConfig, isRefusedClient, networksOf, type GuardConfig } from "@/lib/bot-guard";
import { getClientIp, rateLimit } from "@/lib/rate-limit";
import { isAdminViewer } from "@/lib/admin-viewer";
import { PASS_COOKIE, cookieValue, readPass } from "@/lib/file-guard";
import { HUMAN_CHECK_HEADER } from "@/lib/human-check";

const HOUR = 3_600_000;
const SUMMARY_EVERY = 10 * 60_000;

export interface DataGuardConfig {
  mode: "enforce" | "log" | "off";
  openPerHour: number;
  openPerNetwork: number;
  passPerHour: number;
}

function intEnv(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return v && Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function readDataGuardConfig(
  env: Record<string, string | undefined> = process.env,
): DataGuardConfig {
  const mode = (env.DATA_GUARD ?? "enforce").toLowerCase();
  return {
    mode: mode === "log" || mode === "off" ? mode : "enforce",
    openPerHour: intEnv(env.DATA_OPEN_PER_HOUR, 400),
    openPerNetwork: intEnv(env.DATA_OPEN_PER_NETWORK, 80),
    passPerHour: intEnv(env.DATA_PASS_PER_HOUR, 300),
  };
}

/**
 * Browsers mark a fetch made by a page of this site with
 * `Sec-Fetch-Site: same-origin`; scripts that only copy a browser's user agent
 * usually leave it out. Easy to fake, so it only decides who is checked first.
 */
export function looksScripted(headers: Headers): boolean {
  return !headers.get("user-agent")?.trim() || headers.get("sec-fetch-site") !== "same-origin";
}

type Verdict = "allow" | "check" | "refuse" | "limit";

function freshState(now: number) {
  return {
    hourStart: now,
    open: 0,
    perNetwork: new Map<string, number>(),
    summaryStart: now,
    seen: { open: 0, pass: 0, scripted: 0, checked: 0, refused: 0, limited: 0 },
  };
}
let state = freshState(Date.now());

/** Tests only. */
export function resetDataGuard(now = Date.now()): void {
  state = freshState(now);
}

export function decideData(
  input: { ip: string; userAgent: string | null; scripted: boolean; pass: string | undefined; now?: number },
  config: DataGuardConfig,
  clients: GuardConfig,
  log: (line: string) => void = console.log,
): Verdict {
  if (config.mode === "off") return "allow";
  const now = input.now ?? Date.now();
  if (now - state.summaryStart >= SUMMARY_EVERY) {
    const s = state.seen;
    log(
      `[data-guard] ${Math.round((now - state.summaryStart) / 60_000)}m: open ${s.open}, with pass ${s.pass}, ` +
        `sent to check ${s.checked + s.scripted} (${s.scripted} scripted), refused ${s.refused}, over pass limit ${s.limited}`,
    );
    state.summaryStart = now;
    state.seen = freshState(now).seen;
  }
  if (now - state.hourStart >= HOUR) {
    state.hourStart = now;
    state.open = 0;
    state.perNetwork = new Map();
  }

  let verdict: Verdict;
  const passId = readPass(input.pass, now);
  const net = networksOf(input.ip)?.[0] ?? "unknown";
  const used = state.perNetwork.get(net) ?? 0;
  if (isRefusedClient(input.ip, input.userAgent, clients)) {
    state.seen.refused++;
    verdict = "refuse";
  } else if (passId) {
    const over = rateLimit(`data-pass:${passId}`, { limit: config.passPerHour, windowMs: HOUR });
    if (over) state.seen.limited++;
    else state.seen.pass++;
    verdict = over ? "limit" : "allow";
  } else if (input.scripted) {
    state.seen.scripted++;
    verdict = "check";
  } else if (state.open < config.openPerHour && used < config.openPerNetwork) {
    state.open++;
    state.perNetwork.set(net, used + 1);
    state.seen.open++;
    verdict = "allow";
  } else {
    state.seen.checked++;
    verdict = "check";
  }
  return config.mode === "log" ? "allow" : verdict;
}

/**
 * Call first in a public data route. Returns the response to send instead of
 * the data, or null when the data may be served. `limitKey` adds a limit of 30
 * a minute per address, for routes that do not have one of their own.
 */
export async function guardData(req: Request, limitKey?: string): Promise<NextResponse | null> {
  const ip = getClientIp(req);
  if (limitKey) {
    const limited = rateLimit(`${limitKey}:${ip}`, { limit: 30, windowMs: 60_000 });
    if (limited) return limited;
  }
  const verdict = decideData(
    {
      ip,
      userAgent: req.headers.get("user-agent"),
      scripted: looksScripted(req.headers),
      pass: cookieValue(req, PASS_COOKIE),
    },
    readDataGuardConfig(),
    guardConfig(),
  );
  // The session is read only when the data would not be served.
  if (verdict === "allow" || (await isAdminViewer())) return null;
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  if (verdict === "refuse") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403, headers });
  }
  if (verdict === "limit") {
    return NextResponse.json(
      { error: "נעשו הרבה חיפושים בשעה האחרונה. אפשר להמשיך בעוד זמן קצר." },
      { status: 429, headers: { ...headers, "Retry-After": "600" } },
    );
  }
  return NextResponse.json(
    { error: "נדרש אימות קצר כדי להמשיך. רעננו את העמוד ונסו שוב." },
    { status: 403, headers: { ...headers, [HUMAN_CHECK_HEADER]: "required" } },
  );
}
