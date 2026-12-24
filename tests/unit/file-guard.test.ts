import "./_unreachable-db";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readConfig } from "@/lib/bot-guard";
import {
  PASS_COOKIE, PASS_PER_HOUR, checkFormToken, checkPage, decideFile, issueFormToken, issuePass,
  passCheck, readFileGuardConfig, readPass, resetFileGuard, safeFilePath,
} from "@/lib/file-guard";

const T0 = 1_800_000_000_000;
const UA = "Mozilla/5.0 Chrome/154.0.0.0 Safari/537.36";
const clients = readConfig({ BOT_BLOCK_CIDRS: "161.120.0.0/16" });
const quiet = () => {};
const ask = (ip: string, o: { pass?: string; now?: number; ua?: string } = {}, env = {}) =>
  decideFile({ ip, userAgent: o.ua ?? UA, pass: o.pass, now: o.now ?? T0 }, readFileGuardConfig(env), clients, quiet);

beforeEach(() => resetFileGuard(T0));

test("a download spread over many networks hits the shared budget", () => {
  const env = { FILE_OPEN_PER_HOUR: "50" };
  const got = Array.from({ length: 200 }, (_, i) => ask(`10.${i}.1.1`, {}, env));
  assert.equal(got.filter((v) => v === "allow").length, 50);
  assert.equal(got.filter((v) => v === "check").length, 150);
  assert.equal(ask("10.1.1.1", { now: T0 + 3_600_000 }, env), "allow", "the budget returns after an hour");
});

test("one network cannot use up everyone's budget", () => {
  const env = { FILE_OPEN_PER_NETWORK: "3" };
  assert.deepEqual([1, 2, 3, 4].map((i) => ask(`9.9.9.${i}`, {}, env)), ["allow", "allow", "allow", "check"]);
  assert.equal(ask("8.8.8.8", {}, env), "allow");
});

test("a pass opens files after the budget is gone, up to its own limit", () => {
  const env = { FILE_OPEN_PER_HOUR: "0" };
  const pass = issuePass(T0);
  assert.equal(ask("1.2.3.4", {}, env), "check");
  for (let i = 0; i < PASS_PER_HOUR; i++) assert.equal(ask("1.2.3.4", { pass }, env), "allow");
  assert.equal(ask("1.2.3.4", { pass }, env), "limit");
});

test("forged, altered and expired passes are not accepted", () => {
  const pass = issuePass(T0);
  assert.ok(readPass(pass, T0));
  assert.equal(readPass(pass, T0 + 13 * 3_600_000), null);
  assert.equal(readPass(pass.replace(/~\d+/, "~9999999999999"), T0), null);
  assert.equal(readPass("x~9999999999999.abc", T0), null);
  assert.equal(readPass(issueFormToken("1.2.3.4", T0), T0), null, "a form token is not a pass");
});

test("blocked networks and scripted clients are refused even with a pass", () => {
  const pass = issuePass(T0);
  assert.equal(ask("161.120.184.7", { pass }), "refuse");
  assert.equal(ask("1.2.3.4", { pass, ua: "python-requests/2.32" }), "refuse");
});

test("log mode counts but serves", () => {
  assert.equal(ask("1.2.3.4", {}, { FILE_GUARD: "log", FILE_OPEN_PER_HOUR: "0" }), "allow");
});

test("a form token is tied to the network and expires", () => {
  const t = issueFormToken("1.2.3.4", T0);
  assert.ok(checkFormToken(t, "1.2.3.99", T0));
  assert.ok(!checkFormToken(t, "1.2.9.4", T0));
  assert.ok(!checkFormToken(t, "1.2.3.4", T0 + 3_600_000));
});

test("only our own file URLs are returned to", () => {
  assert.ok(safeFilePath("/api/rulings/documents/12/file"));
  assert.ok(safeFilePath("/api/class-actions/documents/12/file?download=1"));
  for (const bad of ["//evil.com", "https://evil.com", "/api/rulings/documents/1/file\"><script>", "/api/rulings/documents/1/file?x=1", "/admin", null]) {
    assert.equal(safeFilePath(bad), null);
  }
});

test("the summary line names networks, never addresses", () => {
  const lines: string[] = [];
  ask("5.6.7.89");
  decideFile({ ip: "5.6.7.89", userAgent: UA, pass: undefined, now: T0 + 601_000 }, readFileGuardConfig({}), clients, (l) => lines.push(l));
  assert.match(lines[0], /1 file requests; open 1.*5\.6\.7\.0\/24/);
  assert.ok(!lines[0].includes("5.6.7.89"));
});

test("with Turnstile keys the check needs Cloudflare's approval", async (t) => {
  process.env.TURNSTILE_SITE_KEY = "site";
  process.env.TURNSTILE_SECRET_KEY = "secret";
  t.after(() => { delete process.env.TURNSTILE_SITE_KEY; delete process.env.TURNSTILE_SECRET_KEY; });
  let answer = { success: false };
  t.mock.method(globalThis, "fetch", async () => Response.json(answer));
  t.mock.method(console, "warn", quiet);
  const token = issueFormToken("1.2.3.4");
  assert.equal(await passCheck("1.2.3.4", { token }), null);
  assert.equal(await passCheck("1.2.3.4", { token, turnstile: "bad" }), null);
  answer = { success: true };
  assert.ok(readPass((await passCheck("1.2.3.4", { token, turnstile: "ok" }))!));
  const html = await checkPage(new Request("https://www.z-g.co.il/x", { headers: { "x-nonce": "abc=" } }), "/api/rulings/documents/1/file").text();
  assert.match(html, /data-sitekey="site"/);
  assert.match(html, /nonce="abc="/);
});

test("the form route sets the pass and returns to the file", async () => {
  const { POST } = await import("@/app/api/file-check/route");
  const { NextRequest } = await import("next/server");
  const send = (token: string, next = "/api/rulings/documents/7/file") =>
    POST(new NextRequest("https://www.z-g.co.il/api/file-check", {
      method: "POST", body: new URLSearchParams({ token, next }), headers: { "x-forwarded-for": "2.2.2.2" },
    }));
  const ok = await send(issueFormToken("2.2.2.2"));
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get("location"), "/api/rulings/documents/7/file");
  assert.ok(readPass(ok.cookies.get(PASS_COOKIE)?.value));
  assert.equal((await send("junk")).status, 403);
  assert.equal((await send(issueFormToken("2.2.2.2"), "https://evil.com")).status, 400);
});
