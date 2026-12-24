/**
 * Bot guard for page requests (the December 2026 crawl).
 *
 * Run:  node --import tsx --test tests/unit/bot-guard.test.ts
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  checkRequest,
  inCidr,
  isGuardedPath,
  networksOf,
  parseCidr,
  parseIp,
  readConfig,
  resetGuard,
} from "../../src/lib/bot-guard";

const CHROME =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const T0 = 1_800_000_000_000;
const quiet = () => {};

beforeEach(() => resetGuard(T0));

test("parses IPv4, IPv6 and IPv4-mapped addresses", () => {
  assert.deepEqual(parseIp("1.2.3.4"), { v6: false, n: BigInt(0x01020304) });
  assert.deepEqual(parseIp("::ffff:1.2.3.4"), { v6: false, n: BigInt(0x01020304) });
  assert.equal(parseIp("2001:db8::1")?.v6, true);
  assert.equal(parseIp("999.1.1.1"), null);
  assert.equal(parseIp("not an ip"), null);
  assert.equal(parseIp("unknown"), null);
});

test("matches networks", () => {
  const c = parseCidr("43.128.0.0/10")!;
  assert.ok(inCidr(parseIp("43.153.4.5")!, c));
  assert.ok(!inCidr(parseIp("43.192.0.1")!, c));
  const c6 = parseCidr("2400:cb00::/32")!;
  assert.ok(inCidr(parseIp("2400:cb00:1::5")!, c6));
  assert.ok(!inCidr(parseIp("2400:cb01::5")!, c6));
  assert.ok(!inCidr(parseIp("43.153.4.5")!, c6));
  assert.equal(parseCidr("1.2.3.4/33"), null);
  assert.ok(inCidr(parseIp("1.2.3.4")!, parseCidr("1.2.3.4")!));
});

test("labels the narrow and wide network of an address", () => {
  assert.deepEqual(networksOf("43.153.4.5"), ["43.153.4.0/24", "43.153.0.0/16"]);
  assert.deepEqual(networksOf("2001:db8:abcd:12::1"), ["2001:db8:abcd::/48", "2001:db8::/32"]);
});

test("lets a normal browser through and refuses scripted clients", () => {
  const cfg = readConfig({});
  assert.equal(checkRequest({ ip: "5.6.7.8", userAgent: CHROME, isAdmin: false, now: T0 }, cfg, quiet).action, "allow");
  for (const ua of [
    null,
    "",
    "python-requests/2.31",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/120.0.0.0 Safari/537.36",
    "Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)",
    "MirendilBot/1.0 (+https://crawler.mirendil.dev/bot)",
  ]) {
    const v = checkRequest({ ip: "5.6.7.8", userAgent: ua, isAdmin: false, now: T0 }, cfg, quiet);
    assert.equal(v.action, "block", String(ua));
    assert.equal(v.action === "block" && v.status, 403);
  }
});

test("never limits search engines or the admin", () => {
  const cfg = readConfig({ BOT_LIMIT_NARROW: "2", BOT_BLOCK_CIDRS: "66.249.0.0/16" });
  const google = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
  for (let i = 0; i < 10; i++) {
    assert.equal(checkRequest({ ip: "66.249.66.1", userAgent: google, isAdmin: false, now: T0 }, cfg, quiet).action, "allow");
    assert.equal(checkRequest({ ip: "9.9.9.9", userAgent: null, isAdmin: true, now: T0 }, cfg, quiet).action, "allow");
  }
});

test("refuses a listed network and extra user agents from the environment", () => {
  const cfg = readConfig({ BOT_BLOCK_CIDRS: "43.128.0.0/10, junk", BOT_BLOCK_UA: "EvilCrawler" });
  assert.equal(cfg.blockedCidrs.length, 1);
  const net = checkRequest({ ip: "43.153.4.5", userAgent: CHROME, isAdmin: false, now: T0 }, cfg, quiet);
  assert.equal(net.action === "block" && net.reason, "network");
  const ua = checkRequest({ ip: "5.6.7.8", userAgent: "EvilCrawler/1.0", isAdmin: false, now: T0 }, cfg, quiet);
  assert.equal(ua.action === "block" && ua.status, 403);
});

test("an invalid BOT_BLOCK_UA is ignored, not fatal", () => {
  const err = console.error;
  console.error = () => {};
  try {
    assert.equal(readConfig({ BOT_BLOCK_UA: "(" }).extraBadUa, null);
  } finally {
    console.error = err;
  }
});

test("spreads across addresses still hit the network budget, which resets hourly", () => {
  const cfg = readConfig({ BOT_LIMIT_NARROW: "5", BOT_LIMIT_WIDE: "8" });
  const req = (ip: string, now = T0) => checkRequest({ ip, userAgent: CHROME, isAdmin: false, now }, cfg, quiet);
  for (let i = 1; i <= 5; i++) assert.equal(req(`43.153.4.${i}`).action, "allow");
  const sixth = req("43.153.4.99");
  assert.equal(sixth.action === "block" && sixth.status, 429);
  // The /16 budget catches addresses spread over many /24s.
  assert.equal(req("43.153.5.1").action, "allow");
  assert.equal(req("43.153.6.1").action, "allow");
  const wide = req("43.153.7.1");
  assert.equal(wide.action === "block" && wide.reason, "budget 43.153.0.0/16");
  // Another network is unaffected; an hour later the budget is fresh.
  assert.equal(req("5.6.7.8").action, "allow");
  assert.equal(req("43.153.4.1", T0 + 3_600_000).action, "allow");
});

test("log mode counts but never refuses, and off skips everything", () => {
  const lines: string[] = [];
  const cfg = readConfig({ BOT_GUARD: "log" });
  assert.equal(cfg.mode, "log");
  assert.equal(checkRequest({ ip: "5.6.7.8", userAgent: "curl/8", isAdmin: false, now: T0 }, cfg, (l) => lines.push(l)).action, "allow");
  assert.equal(checkRequest({ ip: "5.6.7.8", userAgent: null, isAdmin: false, now: T0 }, readConfig({ BOT_GUARD: "off" }), quiet).action, "allow");
});

test("writes a summary line every ten minutes, by network prefix only", () => {
  const lines: string[] = [];
  const cfg = readConfig({});
  const log = (l: string) => lines.push(l);
  checkRequest({ ip: "43.153.4.5", userAgent: CHROME, isAdmin: false, now: T0 }, cfg, log);
  checkRequest({ ip: "43.153.4.6", userAgent: "python-requests/2", isAdmin: false, now: T0 + 1000 }, cfg, log);
  assert.equal(lines.length, 0);
  checkRequest({ ip: "5.6.7.8", userAgent: CHROME, isAdmin: false, now: T0 + 10 * 60_000 }, cfg, log);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /2 page requests/);
  assert.match(lines[0], /2 43\.153\.4\.0\/24/);
  assert.match(lines[0], /1 user agent/);
  assert.doesNotMatch(lines[0], /43\.153\.4\.5/);
});

test("guards pages and sitemaps, not APIs, files or robots.txt", () => {
  for (const p of ["/", "/rulings/89752", "/sitemap-docs/3", "/sitemap.xml"]) assert.ok(isGuardedPath(p), p);
  for (const p of ["/api/rulings", "/_next/static/x.js", "/uploads/a.pdf", "/admin/posts", "/robots.txt", "/llms.txt", "/.well-known/x"])
    assert.ok(!isGuardedPath(p), p);
});
