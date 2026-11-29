// Access log (finding N5): reads of personal data are logged BEFORE the data
// leaves, a failed log write refuses the request (503, no data), and only an
// admin can read the log. Same mocking style as security.test.ts: auth() and
// prisma are replaced by in-memory fakes driven by `state`.
//
// Run: npm run test:security

/* eslint-disable @typescript-eslint/no-explicit-any -- the prisma/auth fakes are untyped proxies, as in security.test.ts */

import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";

type Session = { user?: { id?: string; email?: string; role?: string } } | null;

const state: {
  session: Session;
  dbCalls: { model: string; method: string; args: any[] }[];
  impl: Record<string, Record<string, (...a: any[]) => any>>;
} = { session: null, dbCalls: [], impl: {} };

beforeEach(() => {
  state.session = null;
  state.dbCalls = [];
  state.impl = {};
});

mock.module("@/lib/auth", {
  namedExports: { auth: async () => state.session },
});

const prisma: any = new Proxy(
  {},
  {
    get(_t, model: string) {
      if (model === "$transaction") {
        return async (arg: any) => (typeof arg === "function" ? arg(prisma) : Promise.all(arg));
      }
      if (model.startsWith("$")) {
        return async (...args: unknown[]) => {
          state.dbCalls.push({ model, method: "", args });
          return [];
        };
      }
      return new Proxy(
        {},
        {
          get(_t2, method: string) {
            return async (...args: any[]) => {
              state.dbCalls.push({ model, method, args });
              const fn = state.impl?.[model]?.[method];
              return fn ? fn(...args) : undefined;
            };
          },
        },
      );
    },
  },
);
mock.module("@/lib/prisma", { namedExports: { prisma } });

const GUEST: Session = { user: { id: "g1", email: "Guest@Example.com", role: "GUEST" } };
const ADMIN: Session = { user: { id: "a1", email: "admin@example.com", role: "ADMIN" } };

const req = (url: string, headers: Record<string, string> = {}) =>
  new NextRequest(url, {
    headers: { "user-agent": "test-agent", "x-forwarded-for": "203.0.113.7", ...headers },
  });
const calls = (model: string, method: string) =>
  state.dbCalls.filter((c) => c.model === model && c.method === method);
const logRows = () => calls("accessLog", "create").map((c) => c.args[0].data);
const failLog = () => {
  throw Object.assign(new Error("db down"), { code: "P1001" });
};
// Routes gated by the whatsapp/timeline helpers are typed as possibly
// returning undefined (the gate's optional `response` key); they never do.
async function call(p: Promise<Response | undefined>): Promise<Response> {
  const r = await p;
  assert.ok(r, "handler returned no response");
  return r;
}

const SUBMISSION = {
  id: "sub_1",
  name: "Dana Secret",
  email: "dana@example.com",
  phone: "050-0000000",
  subject: "private matter",
  message: "the confidential story",
  isRead: false,
  createdAt: new Date("2026-01-01T00:00:00Z"),
};

// ============================================================================
// Submissions (admin list)
// ============================================================================
test("submissions GET: the view is logged (one row, ids + count) before the data is returned", async () => {
  state.session = ADMIN;
  // Hold the log insert open: the handler must not answer until it resolves.
  let releaseLog!: () => void;
  const logWritten = new Promise<void>((r) => (releaseLog = r));
  let logResolved = false;
  state.impl = {
    submission: { findMany: () => [SUBMISSION], count: () => 1 },
    accessLog: {
      create: async () => {
        await logWritten;
        logResolved = true;
        return { id: 1 };
      },
    },
  };
  const { GET } = await import("@/app/api/submissions/route");
  let answered = false;
  const pending = GET(req("https://z-g.co.il/api/submissions?limit=100")).then((r) => {
    answered = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(answered, false, "the response must wait for the access-log insert");
  assert.equal(calls("accessLog", "create").length, 1, "exactly one row per request");

  releaseLog();
  const res = await pending;
  assert.ok(logResolved);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.submissions[0].email, "dana@example.com");

  const [row] = logRows();
  assert.equal(row.actorId, "a1");
  assert.equal(row.actorEmail, "admin@example.com");
  assert.equal(row.actorRole, "ADMIN");
  assert.equal(row.action, "list");
  assert.equal(row.resourceType, "submission");
  assert.equal(row.itemCount, 1);
  assert.deepEqual(row.details.ids, ["sub_1"]);
  assert.equal(row.ip, "203.0.113.7");
  assert.equal(row.userAgent, "test-agent");
});

test("submissions GET: a failed log write yields 503 and no personal data", async () => {
  state.session = ADMIN;
  state.impl = {
    submission: { findMany: () => [SUBMISSION], count: () => 1 },
    accessLog: { create: failLog },
  };
  const { GET } = await import("@/app/api/submissions/route");
  const res = await GET(req("https://z-g.co.il/api/submissions"));
  assert.equal(res.status, 503);
  const text = await res.text();
  for (const leak of ["dana@example.com", "Dana Secret", "confidential", "050-0000000", "sub_1"]) {
    assert.ok(!text.includes(leak), `503 body leaked ${leak}`);
  }
});

test("submissions GET: a non-admin is refused before anything is read or logged", async () => {
  state.session = GUEST;
  const { GET } = await import("@/app/api/submissions/route");
  const res = await GET(req("https://z-g.co.il/api/submissions"));
  assert.equal(res.status, 401);
  assert.equal(calls("submission", "findMany").length, 0);
  assert.equal(calls("accessLog", "create").length, 0);
});

test("user agent is truncated to 300 characters", async () => {
  state.session = ADMIN;
  state.impl = {
    submission: { findMany: () => [], count: () => 0 },
    accessLog: { create: () => ({ id: 1 }) },
  };
  const { GET } = await import("@/app/api/submissions/route");
  await GET(req("https://z-g.co.il/api/submissions", { "user-agent": "x".repeat(5000) }));
  assert.equal(logRows()[0].userAgent.length, 300);
});

// ============================================================================
// WhatsApp
// ============================================================================
const CHAT = { id: "chat_1", workspace: { id: "ws_1", slug: "w", title: "W" } };

test("whatsapp messages GET (guest with access): logged with the guest as actor", async () => {
  state.session = GUEST;
  state.impl = {
    whatsappChat: { findUnique: () => CHAT },
    whatsappWorkspaceAccess: { findUnique: () => ({ id: "acc" }) },
    whatsappMessage: {
      count: () => 1,
      findMany: () => [
        {
          id: "m1",
          timestamp: new Date(),
          sender: "Yossi",
          isSystem: false,
          isHidden: false,
          isStarred: false,
          text: "private words",
          media: null,
        },
      ],
    },
    accessLog: { create: () => ({ id: 1 }) },
  };
  const { GET } = await import("@/app/api/whatsapp/chats/[chatId]/messages/route");
  const res = await call(GET(req("https://z-g.co.il/api/whatsapp/chats/chat_1/messages"), {
    params: Promise.resolve({ chatId: "chat_1" }),
  }));
  assert.equal(res.status, 200);
  const rows = logRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actorEmail, "guest@example.com", "email is stored lowercased");
  assert.equal(rows[0].actorRole, "GUEST");
  assert.equal(rows[0].resourceType, "whatsapp_chat");
  assert.equal(rows[0].resourceId, "chat_1");
  assert.equal(rows[0].itemCount, 1);
  assert.ok(!JSON.stringify(rows[0]).includes("private words"), "message text never goes into the log");
});

test("whatsapp messages GET: a failed log write yields 503 and no messages", async () => {
  state.session = ADMIN;
  state.impl = {
    whatsappChat: { findUnique: () => CHAT },
    whatsappMessage: {
      count: () => 1,
      findMany: () => [
        { id: "m1", timestamp: new Date(), sender: "Yossi", isSystem: false, isHidden: false, isStarred: false, text: "private words", media: null },
      ],
    },
    accessLog: { create: failLog },
  };
  const { GET } = await import("@/app/api/whatsapp/chats/[chatId]/messages/route");
  const res = await call(GET(req("https://z-g.co.il/api/whatsapp/chats/chat_1/messages"), {
    params: Promise.resolve({ chatId: "chat_1" }),
  }));
  assert.equal(res.status, 503);
  const text = await res.text();
  assert.ok(!text.includes("private words") && !text.includes("Yossi"));
});

test("whatsapp media GET: a failed log write yields 503 and no file bytes", async () => {
  state.session = ADMIN;
  state.impl = {
    whatsappMedia: {
      findUnique: (args: any) =>
        args.select?.data
          ? { id: "md1", filename: "photo.jpg", mimeType: "image/jpeg", size: 11, data: Buffer.from("SECRETBYTES") }
          : { chat: { workspaceId: "ws_1" }, messages: [{ id: "m1" }] },
    },
    accessLog: { create: failLog },
  };
  const { GET } = await import("@/app/api/whatsapp/media/[mediaId]/route");
  const res = await call(GET(req("https://z-g.co.il/api/whatsapp/media/md1"), {
    params: Promise.resolve({ mediaId: "md1" }),
  }));
  assert.equal(res.status, 503);
  assert.ok(!(await res.text()).includes("SECRETBYTES"));
});

test("whatsapp media GET: a download is logged once, then served", async () => {
  state.session = ADMIN;
  state.impl = {
    whatsappMedia: {
      findUnique: (args: any) =>
        args.select?.data
          ? { id: "md1", filename: "photo.jpg", mimeType: "image/jpeg", size: 11, data: Buffer.from("SECRETBYTES") }
          : { chat: { workspaceId: "ws_1" }, messages: [{ id: "m1" }] },
    },
    accessLog: { create: () => ({ id: 1 }) },
  };
  const { GET } = await import("@/app/api/whatsapp/media/[mediaId]/route");
  const res = await call(GET(req("https://z-g.co.il/api/whatsapp/media/md1"), {
    params: Promise.resolve({ mediaId: "md1" }),
  }));
  assert.equal(res.status, 200);
  const rows = logRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, "download");
  assert.equal(rows[0].resourceType, "whatsapp_media");
  assert.equal(rows[0].resourceId, "md1");
});

// ============================================================================
// Timeline
// ============================================================================
test("timeline media GET: a failed log write yields 503 and no file bytes", async () => {
  state.session = ADMIN;
  state.impl = {
    timelineMedia: {
      findUnique: (args: any) =>
        args.select?.data
          ? { id: "tm1", filename: "doc.pdf", mimeType: "application/pdf", size: 9, data: Buffer.from("CASEBYTES") }
          : { layer: { projectId: "p1" } },
    },
    accessLog: { create: failLog },
  };
  const { GET } = await import("@/app/api/timeline/media/[mediaId]/route");
  const res = await call(GET(req("https://z-g.co.il/api/timeline/media/tm1"), {
    params: Promise.resolve({ mediaId: "tm1" }),
  }));
  assert.equal(res.status, 503);
  assert.ok(!(await res.text()).includes("CASEBYTES"));
});

test("timeline layer events GET: logged under the project, 503 on failure", async () => {
  state.session = ADMIN;
  state.impl = {
    timelineLayer: { findUnique: () => ({ id: "l1", project: { id: "p1", slug: "p", title: "P" } }) },
    timelineEvent: {
      count: () => 1,
      findMany: () => [
        { id: "e1", timestamp: new Date(), actor: "A", category: null, title: "T", body: "case detail", isHidden: false, isStarred: false, media: [] },
      ],
    },
    accessLog: { create: () => ({ id: 1 }) },
  };
  const { GET } = await import("@/app/api/timeline/layers/[layerId]/events/route");
  const ok = await call(GET(req("https://z-g.co.il/api/timeline/layers/l1/events"), {
    params: Promise.resolve({ layerId: "l1" }),
  }));
  assert.equal(ok.status, 200);
  const [row] = logRows();
  assert.equal(row.resourceType, "timeline_project");
  assert.equal(row.resourceId, "p1");
  assert.equal(row.details.layerId, "l1");

  state.dbCalls = [];
  state.impl.accessLog = { create: failLog };
  const refused = await call(GET(req("https://z-g.co.il/api/timeline/layers/l1/events"), {
    params: Promise.resolve({ layerId: "l1" }),
  }));
  assert.equal(refused.status, 503);
  assert.ok(!(await refused.text()).includes("case detail"));
});

// ============================================================================
// The "מי צפה" screen's API
// ============================================================================
test("access-log API: a GUEST cannot read the log", async () => {
  state.session = GUEST;
  const { GET } = await import("@/app/api/admin/access-log/route");
  const res = await GET(req("https://z-g.co.il/api/admin/access-log"));
  assert.equal(res.status, 401);
  assert.equal(calls("accessLog", "findMany").length, 0, "no log rows read for a non-admin");
});

test("access-log API: anonymous cannot read the log", async () => {
  state.session = null;
  const { GET } = await import("@/app/api/admin/access-log/route");
  const res = await GET(req("https://z-g.co.il/api/admin/access-log"));
  assert.equal(res.status, 401);
  assert.equal(calls("accessLog", "findMany").length, 0);
});

test("access-log API: an admin gets the filtered log; a record filter also matches list rows", async () => {
  state.session = ADMIN;
  state.impl = {
    accessLog: {
      findMany: () => [
        {
          id: 7,
          actorEmail: "guest@example.com",
          actorRole: "GUEST",
          action: "list",
          resourceType: "submission",
          resourceId: null,
          itemCount: 1,
          details: { ids: ["sub_1"] },
          ip: null,
          userAgent: null,
          createdAt: new Date("2026-11-01T00:00:00Z"),
        },
      ],
      count: () => 1,
      create: () => ({ id: 8 }),
    },
  };
  const { GET } = await import("@/app/api/admin/access-log/route");
  const res = await GET(
    req("https://z-g.co.il/api/admin/access-log?resourceType=submission&resourceId=sub_1&actor=GUEST"),
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.entries.length, 1);
  assert.equal(body.pagination.total, 1);

  const where = calls("accessLog", "findMany")[0].args[0].where;
  const and = where.AND as any[];
  assert.ok(and.some((c) => c.resourceType === "submission"));
  assert.ok(and.some((c) => c.actorEmail?.contains === "guest"), "actor filter is lowercased");
  const or = and.find((c) => c.OR)?.OR;
  assert.ok(or.some((c: any) => c.resourceId === "sub_1"));
  assert.ok(or.some((c: any) => c.details?.array_contains?.[0] === "sub_1"));

  // Reading the log is itself logged.
  assert.equal(logRows()[0].resourceType, "access_log");
});

test("access-log API: an unknown resource type is rejected", async () => {
  state.session = ADMIN;
  const { GET } = await import("@/app/api/admin/access-log/route");
  const res = await GET(req("https://z-g.co.il/api/admin/access-log?resourceType=users"));
  assert.equal(res.status, 400);
});

test("access-log API: a failed log write of the read yields 503", async () => {
  state.session = ADMIN;
  state.impl = {
    accessLog: { findMany: () => [], count: () => 0, create: failLog },
  };
  const { GET } = await import("@/app/api/admin/access-log/route");
  const res = await GET(req("https://z-g.co.il/api/admin/access-log"));
  assert.equal(res.status, 503);
});

// ============================================================================
// Append-only: the app has no update/delete path on the log
// ============================================================================
test("no app code updates or deletes access-log rows (only the retention script)", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const path = await import("node:path");
  const root = path.join(process.cwd(), "src");
  const offenders: string[] = [];
  async function walk(dir: string) {
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "generated") continue;
        await walk(p);
      } else if (/\.(ts|tsx)$/.test(ent.name)) {
        const src = await readFile(p, "utf8");
        if (/accessLog\s*\.\s*(update|updateMany|upsert|delete|deleteMany)\b/.test(src)) offenders.push(p);
        if (/(UPDATE|DELETE\s+FROM|TRUNCATE)\s+"?access_logs/i.test(src)) offenders.push(p);
      }
    }
  }
  await walk(root);
  assert.deepEqual(offenders, []);
});
