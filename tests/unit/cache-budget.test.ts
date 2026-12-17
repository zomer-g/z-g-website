/**
 * Byte budgets for the corpus caches (the 2026-12 heap-exhaustion crashes).
 *
 * Run:  node --import tsx --test tests/unit/cache-budget.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateBytes, evictToBudget, heapShareBytes, totalBytes } from "../../src/lib/cache-budget";

const entry = (bytes: number) => ({ bytes });

test("estimateBytes grows with the number and size of items", () => {
  const small = Array.from({ length: 100 }, (_, i) => ({ id: i, t: "קצר" }));
  const big = Array.from({ length: 100 }, (_, i) => ({ id: i, t: "ארוך".repeat(200) }));
  assert.equal(estimateBytes([]), 0);
  assert.ok(estimateBytes(small) > 0);
  assert.ok(estimateBytes(big) > estimateBytes(small) * 10);
  const many = Array.from({ length: 10_000 }, (_, i) => ({ id: i, t: "קצר" }));
  const ratio = estimateBytes(many) / estimateBytes(small);
  assert.ok(ratio > 80 && ratio < 120, `sampled estimate scales with count (${ratio})`);
});

test("evicts least-recently-used entries until under the byte budget", () => {
  const m = new Map([["a", entry(40)], ["b", entry(40)], ["c", entry(40)]]);
  evictToBudget(m, 100, 10);
  assert.deepEqual([...m.keys()], ["b", "c"]);
  assert.equal(totalBytes(m), 80);
});

test("the entry cap still applies when bytes are small", () => {
  const m = new Map([["a", entry(1)], ["b", entry(1)], ["c", entry(1)]]);
  evictToBudget(m, 1_000, 2);
  assert.deepEqual([...m.keys()], ["b", "c"]);
});

test("the newest entry stays even when it alone is over budget", () => {
  const m = new Map([["old", entry(10)], ["huge", entry(500)]]);
  evictToBudget(m, 100, 10);
  assert.deepEqual([...m.keys()], ["huge"]);
});

test("heapShareBytes is a share of the real heap limit", () => {
  const tenth = heapShareBytes(0.1);
  assert.ok(tenth > 0);
  assert.ok(Math.abs(heapShareBytes(0.2) - 2 * tenth) <= 1);
});
