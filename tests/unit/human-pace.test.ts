/**
 * Human-pace limit on the open read interfaces (MCP server, content API).
 *
 * Run:  node --import tsx --test tests/unit/human-pace.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { HUMAN_PACE, humanPaceLimit } from "../../src/lib/rate-limit";

test("allows a burst of 20 calls a minute, then answers 429 with Retry-After", async () => {
  const ip = "198.51.100.1";
  for (let i = 0; i < 20; i++) assert.equal(humanPaceLimit(ip), null, `call ${i + 1}`);
  const res = humanPaceLimit(ip);
  assert.ok(res);
  assert.equal(res.status, 429);
  const retry = Number(res.headers.get("Retry-After"));
  assert.ok(retry >= 1 && retry <= 60, `Retry-After ${retry}`);
  assert.match((await res.json()).error, /20 calls per minute/);
});

test("a batch spends one unit per call", () => {
  const ip = "198.51.100.2";
  assert.equal(humanPaceLimit(ip, 5), null);
  assert.equal(humanPaceLimit(ip, 15), null);
  assert.ok(humanPaceLimit(ip, 1));
});

test("each address has its own budget", () => {
  assert.equal(humanPaceLimit("198.51.100.3", 20), null);
  assert.ok(humanPaceLimit("198.51.100.3"));
  assert.equal(humanPaceLimit("198.51.100.4"), null);
});

test("the windows go from a burst to a day, each tighter per unit of time", () => {
  assert.deepEqual(HUMAN_PACE.map((w) => w.name), ["minute", "hour", "day"]);
  for (let i = 1; i < HUMAN_PACE.length; i++) {
    assert.ok(HUMAN_PACE[i].limit > HUMAN_PACE[i - 1].limit);
    assert.ok(HUMAN_PACE[i].limit / HUMAN_PACE[i].windowMs < HUMAN_PACE[i - 1].limit / HUMAN_PACE[i - 1].windowMs);
  }
});
