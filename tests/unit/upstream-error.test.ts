import { test } from "node:test";
import assert from "node:assert/strict";
import { upstreamErrorResponse } from "@/lib/upstream-error";

test("TAG-IT's own error text goes to the log, never to the visitor", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const res = upstreamErrorResponse("mmm", { status: 400, body: "unknown_field meta.secret_name" });
  const text = await res.text();
  assert.equal(res.status, 502);
  assert.doesNotMatch(text, /secret_name|unknown_field|TAG-IT/);
  assert.equal(JSON.parse(text).upstreamStatus, 400);
  assert.match(String(log.mock.calls[0].arguments[0]), /secret_name/);
});
