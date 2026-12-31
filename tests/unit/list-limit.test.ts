import "./_unreachable-db";
import { test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest, NextResponse } from "next/server";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { openPart, withListLimit } from "@/lib/list-limit";
import { isSignedInVisitor } from "@/lib/xhost-identity";
import { SIGN_IN_HEADER } from "@/lib/sign-in-limit";

const rows = Array.from({ length: 24 }, (_, i) => i);
let asked = "";
const route = (seeAll: boolean, body: unknown = { total: 900, items: rows, snippets: rows, facets: rows }, status = 200) =>
  withListLimit(
    async (req) => {
      asked = new URL(req.url).search;
      return NextResponse.json(body, { status, headers: { "Cache-Control": "public, s-maxage=120" } });
    },
    async () => seeAll,
  );
const ask = (qs = "") => new NextRequest(`https://www.z-g.co.il/api/mmm/documents${qs}`);

test("without a sign-in only the first 10 results leave the server", async () => {
  const res = await route(false)(ask("?q=a&skip=24&page=3&limit=100"));
  const body = await res.json();
  assert.equal(body.items.length, 10);
  assert.equal(body.snippets.length, 10);
  assert.equal(body.facets.length, 24, "filters are not results");
  assert.equal(body.total, 900);
  assert.equal(asked, "?q=a&limit=10", "a later page is answered with the first one");
  assert.equal(res.headers.get(SIGN_IN_HEADER), "more");
  assert.equal(res.headers.get("cache-control"), "private, no-store");
});

test("a smaller limit is kept; an invalid one is not", async () => {
  for (const [given, used] of [["5", "5"], ["-3", "10"], ["x", "10"], ["1e9", "10"], ["0.5", "10"]]) {
    await route(false)(ask(`?limit=${given}`));
    assert.equal(asked, `?limit=${used}`);
  }
});

test("a signed-in visitor gets the request as asked", async () => {
  const res = await route(true)(ask("?skip=24&limit=24"));
  assert.equal((await res.json()).items.length, 24);
  assert.equal(asked, "?skip=24&limit=24");
  assert.equal(res.headers.get(SIGN_IN_HEADER), "none");
});

test("ten results or fewer ask for nothing", async () => {
  const res = await route(false, { total: 10, items: rows.slice(0, 10) })(ask());
  assert.equal(res.headers.get(SIGN_IN_HEADER), "none");
});

test("refusals and filter settings pass through untouched", async () => {
  assert.equal((await route(false, { error: "x" }, 403)(ask())).status, 403);
  const meta = await route(false, { configOnly: true, items: rows })(ask("?meta=1"));
  assert.equal((await meta.json()).items.length, 24);
  assert.equal(meta.headers.get(SIGN_IN_HEADER), null);
});

test("only a genuine, current sign-in to this site counts", async () => {
  const real = await generateKeyPair("RS256");
  const other = await generateKeyPair("RS256");
  const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(real.publicKey)), kid: "k", alg: "RS256" }] });
  const token = (o: { iss?: string; aud?: string; exp?: number; key?: CryptoKey } = {}) =>
    new SignJWT({ email: "visitor@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setSubject("1").setIssuer(o.iss ?? "https://auth.xhostd.com").setAudience(o.aud ?? "www.z-g.co.il")
      .setIssuedAt().setExpirationTime(o.exp ?? Math.floor(Date.now() / 1000) + 3600)
      .sign(o.key ?? real.privateKey);
  assert.equal(await isSignedInVisitor(await token(), keys), true);
  assert.equal(await isSignedInVisitor(undefined, keys), false);
  assert.equal(await isSignedInVisitor("a.b.c", keys), false);
  assert.equal(await isSignedInVisitor(await token({ key: other.privateKey }), keys), false, "forged");
  assert.equal(await isSignedInVisitor(await token({ aud: "evil.xhostd.app" }), keys), false, "another site");
  assert.equal(await isSignedInVisitor(await token({ iss: "https://evil.example" }), keys), false);
  assert.equal(await isSignedInVisitor(await token({ exp: 1_700_000_000 }), keys), false, "expired");
  const none = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${(await token()).split(".")[1]}.`;
  assert.equal(await isSignedInVisitor(none, keys), false, "unsigned");
});

test("MCP and API lists: 10 without a sign-in, all with one, and `more` says which", () => {
  assert.deepEqual(openPart(rows, false), { items: rows.slice(0, 10), total: 24, more: true });
  assert.deepEqual(openPart(rows, true), { items: rows, total: 24, more: false });
  assert.deepEqual(openPart([1, 2], false), { items: [1, 2], total: 2, more: false });
});
