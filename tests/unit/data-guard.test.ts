import "./_unreachable-db";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readConfig } from "@/lib/bot-guard";
import { decideData, guardData, looksScripted, readDataGuardConfig, resetDataGuard } from "@/lib/data-guard";
import { checkPage, issuePass, safeFilePath } from "@/lib/file-guard";
import { HUMAN_CHECK_DONE_PATH, HUMAN_CHECK_HEADER } from "@/lib/human-check";

const T0 = 1_800_000_000_000;
const UA = "Mozilla/5.0 Chrome/154.0.0.0 Safari/537.36";
const clients = readConfig({ BOT_BLOCK_CIDRS: "161.120.0.0/16" });
const quiet = () => {};
const ask = (
  ip: string,
  o: { pass?: string; now?: number; ua?: string; scripted?: boolean } = {},
  env: Record<string, string> = {},
) =>
  decideData(
    { ip, userAgent: o.ua ?? UA, scripted: o.scripted ?? false, pass: o.pass, now: o.now ?? T0 },
    readDataGuardConfig(env),
    clients,
    quiet,
  );

beforeEach(() => resetDataGuard(T0));

test("searches spread over many networks hit the shared budget", () => {
  const env = { DATA_OPEN_PER_HOUR: "50" };
  const got = Array.from({ length: 200 }, (_, i) => ask(`10.${i}.1.1`, {}, env));
  assert.equal(got.filter((v) => v === "allow").length, 50);
  assert.equal(got.filter((v) => v === "check").length, 150);
  assert.equal(ask("10.1.1.1", { now: T0 + 3_600_000 }, env), "allow", "the budget returns after an hour");
});

test("one network cannot use up everyone's budget", () => {
  const env = { DATA_OPEN_PER_NETWORK: "2" };
  assert.deepEqual([1, 2, 3].map((i) => ask(`9.9.9.${i}`, {}, env)), ["allow", "allow", "check"]);
  assert.equal(ask("8.8.8.8", {}, env), "allow");
});

test("a scripted request is checked at once and does not spend the open budget", () => {
  const env = { DATA_OPEN_PER_HOUR: "1" };
  assert.equal(ask("1.2.3.4", { scripted: true }, env), "check");
  assert.equal(ask("1.2.3.4", {}, env), "allow");
});

test("a pass opens the data, up to its own limit; blocked clients stay out", () => {
  const env = { DATA_OPEN_PER_HOUR: "0", DATA_PASS_PER_HOUR: "3" };
  const pass = issuePass(T0);
  assert.deepEqual([1, 2, 3, 4].map(() => ask("1.2.3.4", { pass }, env)), ["allow", "allow", "allow", "limit"]);
  assert.equal(ask("161.120.1.1", { pass: issuePass(T0) }), "refuse");
  assert.equal(ask("1.2.3.4", { pass: issuePass(T0), ua: "python-requests/2.32" }), "refuse");
});

test("log mode counts but serves", () => {
  assert.equal(ask("1.2.3.4", { scripted: true }, { DATA_GUARD: "log" }), "allow");
});

test("a browser fetch from this site is not scripted; a bare client is", () => {
  assert.equal(looksScripted(new Headers({ "user-agent": UA, "sec-fetch-site": "same-origin" })), false);
  assert.equal(looksScripted(new Headers({ "user-agent": UA })), true);
  assert.equal(looksScripted(new Headers({ "user-agent": UA, "sec-fetch-site": "cross-site" })), true);
  assert.equal(looksScripted(new Headers({ "sec-fetch-site": "same-origin" })), true);
});

test("the answer to a suspect request asks for the check and is never cached", async (t) => {
  t.mock.method(console, "log", quiet);
  resetDataGuard();
  const res = await guardData(
    new Request("https://www.z-g.co.il/api/rulings", { headers: { "user-agent": UA, "x-forwarded-for": "1.2.3.4" } }),
  );
  assert.equal(res?.status, 403);
  assert.equal(res?.headers.get(HUMAN_CHECK_HEADER), "required");
  assert.equal(res?.headers.get("cache-control"), "no-store");
});

test("the check may return to the overlay's end page and speaks of a search", async () => {
  assert.equal(safeFilePath(HUMAN_CHECK_DONE_PATH), HUMAN_CHECK_DONE_PATH);
  assert.equal(safeFilePath(HUMAN_CHECK_DONE_PATH + "/../admin"), null);
  const html = await checkPage(new Request("https://www.z-g.co.il/api/human-check"), HUMAN_CHECK_DONE_PATH).text();
  assert.match(html, /בחיפוש/);
  assert.doesNotMatch(html, /הקובץ/);
});
