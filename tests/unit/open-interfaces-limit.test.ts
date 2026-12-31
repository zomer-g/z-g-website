/**
 * The MCP server and the open JSON API list at most 10 items to a caller who
 * has not signed in, whatever limit is asked for.
 *
 * Run:  node --import tsx --test tests/unit/open-interfaces-limit.test.ts
 */
import "./_unreachable-db";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";

const day = new Date("2026-12-01T00:00:00Z");
const link = (i: number) => ({
  type: "text",
  text: `פסק דין ${i}`,
  marks: [{ type: "link", attrs: { href: `/uploads/doc-${i}.pdf` } }],
});
const posts = Array.from({ length: 24 }, (_, i) => ({
  id: `p${i}`, slug: `post-${i}`, title: `חופש מידע ${i}`, excerpt: "", category: null, tags: [],
  publishedAt: day, createdAt: day, updatedAt: day,
  // The first article alone has 12 documents.
  content: { type: "doc", content: [{ type: "paragraph", content: i ? [link(i + 100)] : Array.from({ length: 12 }, (_, d) => link(d)) }] },
}));
// Must be set before the routes load the shared client.
(globalThis as unknown as { prisma: unknown }).prisma = new Proxy({}, {
  get: (_, model) => ({
    findMany: async () => (model === "post" ? posts : []),
    findUnique: async () => null,
    findFirst: async () => null,
    create: async () => ({}),
  }),
});

let ip = 0;
const headers = () => ({ "x-forwarded-for": `198.51.100.${++ip}` });

async function tool(name: string, args: Record<string, unknown> = {}) {
  const { POST } = await import("@/app/api/mcp/site/route");
  const res = await POST(new NextRequest("https://www.z-g.co.il/api/mcp/site", {
    method: "POST",
    headers: { ...headers(), "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }));
  const { result } = await res.json();
  return { data: result.structuredContent, text: result.content[0].text as string };
}
async function api(path: "content" | "updates", qs = "") {
  const { GET } = path === "content" ? await import("@/app/api/v1/content/route") : await import("@/app/api/v1/updates/route");
  const res = await GET(new NextRequest(`https://www.z-g.co.il/api/v1/${path}${qs}`, { headers: headers() }));
  return { res, body: await res.json() };
}

afterEach(() => { delete process.env.LIST_SIGN_IN; });

test("MCP lists stop at 10 and say there are more", async () => {
  const list = await tool("site_list", { type: "article" });
  assert.equal(list.data.items.length, 10);
  assert.equal(list.data.total, 24);
  assert.equal(list.data.more, true);
  assert.match(list.text, /10 מתוך 24/);
  assert.equal((await tool("site_search", { query: "חופש מידע", type: "article", limit: 25 })).data.results.length, 10);
  assert.equal((await tool("site_documents")).data.documents.length, 10);
  assert.equal((await tool("site_updates", { limit: 200 })).data.items.length, 10);
});

test("a smaller limit is kept, and one item's documents are listed in full", async () => {
  const hits = await tool("site_search", { query: "חופש מידע", type: "article", limit: 3 });
  assert.equal(hits.data.results.length, 3);
  assert.equal((await tool("site_documents", { id: "article:post-0" })).data.documents.length, 12);
  assert.equal((await tool("site_get", { id: "article:post-0" })).data.documents.length, 12);
});

test("the JSON API stops at 10, and its lists are not cached for others", async () => {
  for (const [path, qs] of [
    ["content", "?type=article"],
    ["content", "?q=חופש&limit=25"],
    ["updates", "?limit=200"],
  ] as const) {
    const { res, body } = await api(path, qs);
    assert.equal((body.items ?? body.results).length, 10, path + qs);
    assert.equal(body.more, true);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
  }
});

test("the RSS feed is not a way around it", async () => {
  const { GET } = await import("@/app/feed.xml/route");
  const xml = await (await GET(new NextRequest("https://www.z-g.co.il/feed.xml?limit=200", { headers: headers() }))).text();
  assert.equal(xml.match(/<item>/g)?.length, 10);
});

test("the updates API spends the budget shared with the MCP server", async () => {
  const { humanPaceLimit } = await import("@/lib/rate-limit");
  assert.equal(humanPaceLimit(`198.51.100.${ip + 1}`, 20), null);
  assert.equal((await api("updates")).res.status, 429);
});

test("LIST_SIGN_IN=off lifts the limit", async () => {
  process.env.LIST_SIGN_IN = "off";
  assert.equal((await tool("site_list", { type: "article" })).data.items.length, 24);
  assert.equal((await api("content", "?type=article")).body.items.length, 24);
});
