/**
 * Bot guard for page requests (the December 2026 crawl).
 *
 * In December 2026 a crawler copied the rulings corpus through thousands of
 * IPs, most in Singapore, the US and China: about 67 requests per address in
 * a week, so a per-IP limit never fires. What gives it away is the network
 * the addresses share and the client it identifies as. This guard works at
 * those levels:
 *
 *  - BOT_BLOCK_UA: a regex of user agents to refuse (403). The built-in list
 *    covers scripted clients and known aggressive scrapers.
 *  - BOT_BLOCK_CIDRS: comma-separated networks to refuse (403).
 *  - An hourly page budget per network (/24 and /16 for IPv4, /48 and /32 for
 *    IPv6). Over the budget the network gets 429 until the hour ends.
 *
 * BOT_GUARD picks the mode: "enforce" (default) refuses, "log" only counts,
 * "off" skips the guard. Every ten minutes it logs one summary line with the
 * busiest networks and user agents, by prefix only, never a full address, so
 * the lists above can be tuned from the runtime log and a restart, without a
 * build.
 *
 * Search engines and the site's admin are never limited. In-memory and
 * per-process, like rate-limit.ts: the site runs as one instance.
 */

export type GuardMode = "enforce" | "log" | "off";

export type Verdict =
  | { action: "allow" }
  | { action: "block"; status: 403 | 429; reason: string };

/* ---------- configuration ---------- */

/** Search engines and link previews we want in. Matched on the user agent. */
const GOOD_BOTS =
  /Googlebot|Google-InspectionTool|GoogleOther|Storebot-Google|AdsBot-Google|Mediapartners-Google|APIs-Google|bingbot|BingPreview|DuckDuckBot|Applebot|YandexBot|facebookexternalhit|Twitterbot|LinkedInBot|WhatsApp|TelegramBot|Slackbot|Discordbot|OAI-SearchBot|ChatGPT-User|PerplexityBot|Perplexity-User|Claude-User|Claude-SearchBot/i;

/** Scripted clients and scrapers that ignore robots.txt or crawl hard. */
const DEFAULT_BAD_UA =
  /HeadlessChrome|PhantomJS|Puppeteer|Playwright|python-requests|python-urllib|python-httpx|aiohttp|httpx|Go-http-client|okhttp|Java\/|libwww-perl|Scrapy|node-fetch|axios\/|undici|Bytespider|PetalBot|MJ12bot|DotBot|SemrushBot|AhrefsBot|DataForSeoBot|Barkrowler|BLEXBot|serpstatbot|ImagesiftBot|Amazonbot|SeekportBot|Sogou|YisouSpider|zoominfobot|MauiBot|AwarioBot|MirendilBot/i;

export interface GuardConfig {
  mode: GuardMode;
  badUa: RegExp;
  extraBadUa: RegExp | null;
  blockedCidrs: Cidr[];
  /** Page requests per hour allowed from one /24 (IPv4) or /48 (IPv6). */
  perNarrow: number;
  /** Page requests per hour allowed from one /16 (IPv4) or /32 (IPv6). */
  perWide: number;
}

function intEnv(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function readConfig(env: Record<string, string | undefined> = process.env): GuardConfig {
  const mode = (env.BOT_GUARD ?? "enforce").toLowerCase();
  let extraBadUa: RegExp | null = null;
  if (env.BOT_BLOCK_UA) {
    try {
      extraBadUa = new RegExp(env.BOT_BLOCK_UA, "i");
    } catch {
      console.error("[bot-guard] BOT_BLOCK_UA is not a valid regex; ignored");
    }
  }
  return {
    mode: mode === "log" || mode === "off" ? mode : "enforce",
    badUa: DEFAULT_BAD_UA,
    extraBadUa,
    blockedCidrs: (env.BOT_BLOCK_CIDRS ?? "")
      .split(",")
      .map((s) => parseCidr(s.trim()))
      .filter((c): c is Cidr => c !== null),
    perNarrow: intEnv(env.BOT_LIMIT_NARROW, 600),
    perWide: intEnv(env.BOT_LIMIT_WIDE, 3000),
  };
}

/* ---------- addresses ---------- */

export interface Cidr {
  v6: boolean;
  base: bigint;
  bits: number;
}

function ipv4ToBig(ip: string): bigint | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = BigInt(0);
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = (n << BigInt(8)) | BigInt(v);
  }
  return n;
}

function ipv6ToBig(ip: string): bigint | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  // An embedded IPv4 tail (::ffff:1.2.3.4) becomes two hex groups.
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const n = ipv4ToBig(v4[1]);
    if (n === null) return null;
    s = s.slice(0, -v4[1].length) + ((n >> BigInt(16)) & BigInt(0xffff)).toString(16) + ":" + (n & BigInt(0xffff)).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  let n = BigInt(0);
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    n = (n << BigInt(16)) | BigInt(parseInt(g, 16));
  }
  return n;
}

/** IPv4-mapped IPv6 (::ffff:a.b.c.d) is treated as the IPv4 address. */
export function parseIp(ip: string): { v6: boolean; n: bigint } | null {
  const v4 = ipv4ToBig(ip);
  if (v4 !== null) return { v6: false, n: v4 };
  const v6 = ipv6ToBig(ip);
  if (v6 === null) return null;
  if (v6 >> BigInt(32) === BigInt(0xffff)) return { v6: false, n: v6 & BigInt(0xffffffff) };
  return { v6: true, n: v6 };
}

export function parseCidr(s: string): Cidr | null {
  if (!s) return null;
  const [addr, bitsStr] = s.split("/");
  const ip = parseIp(addr);
  if (!ip) return null;
  const max = ip.v6 ? 128 : 32;
  const bits = bitsStr === undefined ? max : Number(bitsStr);
  if (!Number.isInteger(bits) || bits < 0 || bits > max) return null;
  const shift = BigInt(max - bits);
  return { v6: ip.v6, base: (ip.n >> shift) << shift, bits };
}

export function inCidr(ip: { v6: boolean; n: bigint }, c: Cidr): boolean {
  if (ip.v6 !== c.v6) return false;
  const shift = BigInt((c.v6 ? 128 : 32) - c.bits);
  return (ip.n >> shift) << shift === c.base;
}

function prefixLabel(ip: { v6: boolean; n: bigint }, bits: number): string {
  const max = ip.v6 ? 128 : 32;
  const shift = BigInt(max - bits);
  const base = (ip.n >> shift) << shift;
  if (!ip.v6) {
    const o = [BigInt(24), BigInt(16), BigInt(8), BigInt(0)].map((s) => Number((base >> s) & BigInt(0xff)));
    return `${o.join(".")}/${bits}`;
  }
  const g: string[] = [];
  for (let i = 7; i >= 0; i--) g.push(((base >> BigInt(i * 16)) & BigInt(0xffff)).toString(16));
  return `${g.slice(0, Math.ceil(bits / 16)).join(":")}::/${bits}`;
}

/** The two networks a request is counted against: narrow, then wide. */
export function networksOf(ipStr: string): [string, string] | null {
  const ip = parseIp(ipStr);
  if (!ip) return null;
  return ip.v6
    ? [prefixLabel(ip, 48), prefixLabel(ip, 32)]
    : [prefixLabel(ip, 24), prefixLabel(ip, 16)];
}

/* ---------- state ---------- */

const HOUR = 3_600_000;
const SUMMARY_EVERY = 10 * 60_000;

interface State {
  hourStart: number;
  counts: Map<string, number>;
  summaryStart: number;
  seenNarrow: Map<string, number>;
  seenUa: Map<string, number>;
  seen: number;
  blocked: Map<string, number>;
}

function freshState(now: number): State {
  return {
    hourStart: now,
    counts: new Map(),
    summaryStart: now,
    seenNarrow: new Map(),
    seenUa: new Map(),
    seen: 0,
    blocked: new Map(),
  };
}

let state = freshState(Date.now());

/** Tests only. */
export function resetGuard(now = Date.now()): void {
  state = freshState(now);
}

function bump(m: Map<string, number>, k: string, by = 1): number {
  const v = (m.get(k) ?? 0) + by;
  m.set(k, v);
  return v;
}

function top(m: Map<string, number>, n: number): string {
  return [...m.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k, v]) => `${v} ${k}`)
    .join(" | ");
}

function maybeSummarize(now: number, log: (line: string) => void): void {
  if (now - state.summaryStart < SUMMARY_EVERY) return;
  if (state.seen > 0) {
    log(
      `[bot-guard] ${Math.round((now - state.summaryStart) / 60_000)}m: ${state.seen} page requests; ` +
        `blocked: ${top(state.blocked, 5) || "none"}; ` +
        `networks: ${top(state.seenNarrow, 15)}; ` +
        `agents: ${top(state.seenUa, 8)}`,
    );
  }
  state.summaryStart = now;
  state.seenNarrow = new Map();
  state.seenUa = new Map();
  state.seen = 0;
  state.blocked = new Map();
}

/* ---------- decision ---------- */

export interface GuardInput {
  ip: string;
  userAgent: string | null;
  isAdmin: boolean;
  now?: number;
}

export function checkRequest(
  input: GuardInput,
  config: GuardConfig,
  log: (line: string) => void = console.log,
): Verdict {
  if (config.mode === "off") return { action: "allow" };
  const now = input.now ?? Date.now();
  if (now - state.hourStart >= HOUR) {
    state.hourStart = now;
    state.counts = new Map();
  }
  maybeSummarize(now, log);

  const ua = (input.userAgent ?? "").trim();
  const nets = networksOf(input.ip);
  state.seen++;
  if (nets) bump(state.seenNarrow, nets[0]);
  bump(state.seenUa, ua ? ua.slice(0, 110) : "(none)");

  if (input.isAdmin || (ua && GOOD_BOTS.test(ua))) return { action: "allow" };

  let verdict: Verdict = { action: "allow" };
  const parsed = parseIp(input.ip);

  if (!ua) {
    verdict = { action: "block", status: 403, reason: "no user agent" };
  } else if (config.badUa.test(ua) || config.extraBadUa?.test(ua)) {
    verdict = { action: "block", status: 403, reason: "user agent" };
  } else if (parsed && config.blockedCidrs.some((c) => inCidr(parsed, c))) {
    verdict = { action: "block", status: 403, reason: "network" };
  } else if (nets) {
    const narrow = bump(state.counts, nets[0]);
    const wide = bump(state.counts, nets[1]);
    if (narrow > config.perNarrow) {
      verdict = { action: "block", status: 429, reason: `budget ${nets[0]}` };
    } else if (wide > config.perWide) {
      verdict = { action: "block", status: 429, reason: `budget ${nets[1]}` };
    }
  }

  if (verdict.action === "block") {
    bump(state.blocked, verdict.reason);
    if (config.mode === "log") return { action: "allow" };
  }
  return verdict;
}

/**
 * Would this client be refused whatever its volume: a listed user agent or a
 * blocked network? Used by file-guard.ts, which keeps its own budgets.
 */
export function isRefusedClient(ip: string, userAgent: string | null, config: GuardConfig): boolean {
  if (config.mode !== "enforce") return false;
  const ua = (userAgent ?? "").trim();
  if (ua && (config.badUa.test(ua) || config.extraBadUa?.test(ua))) return true;
  const parsed = parseIp(ip);
  return parsed !== null && config.blockedCidrs.some((c) => inCidr(parsed, c));
}

/** Paths the guard looks at: pages and the sitemaps, not APIs or files. */
export function isGuardedPath(pathname: string): boolean {
  // The files that tell crawlers and AI agents the rules must reach them all.
  if (pathname === "/robots.txt" || pathname === "/llms.txt") return false;
  return !(
    pathname.startsWith("/api/") ||
    pathname.startsWith("/_next/") ||
    pathname.startsWith("/uploads/") ||
    pathname.startsWith("/seed-uploads/") ||
    pathname.startsWith("/admin") ||
    pathname.startsWith("/.well-known/")
  );
}

let cached: GuardConfig | null = null;
export function guardConfig(): GuardConfig {
  return (cached ??= readConfig());
}
