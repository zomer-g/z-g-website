import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { CONTENT_DEFAULTS } from "@/lib/content-defaults";

/**
 * Recursive merge so the editor sees every field — even ones that were
 * added to the defaults after the DB row was last saved. Without this,
 * adding a new section to content-defaults silently breaks the admin UI
 * for any page already in the DB (the new field arrives as `undefined`).
 * Matches the deepMerge in src/lib/content.ts which is used by the public
 * pages.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function deepMerge(defaults: any, overrides: any): any {
  if (overrides === undefined || overrides === null) return defaults;
  if (
    typeof defaults !== "object" ||
    defaults === null ||
    Array.isArray(defaults)
  ) {
    return overrides;
  }
  const result = { ...defaults };
  for (const key of Object.keys(overrides)) {
    if (overrides[key] !== undefined) {
      result[key] =
        typeof defaults[key] === "object" &&
        defaults[key] !== null &&
        !Array.isArray(defaults[key])
          ? deepMerge(defaults[key], overrides[key])
          : overrides[key];
    }
  }
  return result;
}

function mergeWithDefaults(slug: string, content: unknown): unknown {
  const defaults = CONTENT_DEFAULTS[slug];
  if (!defaults) return content;
  return deepMerge(defaults, content);
}

/* ─── Page title labels ─── */

const PAGE_TITLES: Record<string, string> = {
  home: "דף הבית",
  about: "אודות",
  contact: "צור קשר",
  header: "כותרת עליונה",
  footer: "כותרת תחתונה",
  services: "תחומי עיסוק",
  articles: "מאמרים",
  media: "מדיה",
  "article-detail": "עמוד מאמר (תבנית)",
  "service-detail": "עמוד שירות (תבנית)",
};

/* ─── Helper: ensure page exists (auto-creates from defaults) ─── */

async function ensurePageExists(slug: string) {
  let page = await prisma.page.findUnique({ where: { slug } });

  if (!page && CONTENT_DEFAULTS[slug]) {
    // Auto-create the page with default content
    page = await prisma.page.create({
      data: {
        slug,
        title: PAGE_TITLES[slug] ?? slug,
        content: CONTENT_DEFAULTS[slug] as any,
        draftContent: CONTENT_DEFAULTS[slug] as any,
        status: "PUBLISHED",
        publishedAt: new Date(),
      },
    });
  }

  return page;
}

/* ── GET /api/content/[slug] ── */

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await params;
    const isDraft = req.nextUrl.searchParams.get("draft") === "true";
    const isAdmin = (await auth())?.user?.role === "ADMIN";

    // Only the admin editor may auto-create a row for a known slug; a public
    // read never writes, and sees only a page whose status is PUBLISHED.
    // (The public site reads page.content directly via getPageContent.)
    const page = isAdmin
      ? await ensurePageExists(slug)
      : await prisma.page.findUnique({ where: { slug } });

    if (!page || (!isAdmin && page.status !== "PUBLISHED")) {
      return NextResponse.json(
        { error: "הדף לא נמצא" },
        { status: 404 }
      );
    }

    // Draft content requires admin auth
    if (isDraft) {
      if (!isAdmin) {
        return NextResponse.json(
          { error: "נדרשת הזדהות" },
          { status: 401 }
        );
      }
      return NextResponse.json({
        content: mergeWithDefaults(slug, page.draftContent ?? page.content),
        status: page.status,
        publishedAt: page.publishedAt,
        updatedAt: page.updatedAt,
        title: page.title,
      });
    }

    return NextResponse.json({
      content: mergeWithDefaults(slug, page.content),
      status: page.status,
      publishedAt: page.publishedAt,
      updatedAt: page.updatedAt,
      title: page.title,
    });
  } catch (error) {
    console.error("GET /api/content/[slug] error:", error);
    return NextResponse.json(
      { error: "שגיאה בטעינת התוכן" },
      { status: 500 }
    );
  }
}

/* ── PUT /api/content/[slug] — Save Draft ── */

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  try {
    const session = await auth();
    if (session?.user?.role !== "ADMIN") {
      return NextResponse.json(
        { error: "נדרשת הזדהות לביצוע פעולה זו" },
        { status: 401 }
      );
    }

    const { slug } = await params;
    const body = await req.json();

    if (!body.content || typeof body.content !== "object") {
      return NextResponse.json(
        { error: "תוכן לא תקין" },
        { status: 400 }
      );
    }

    // Auto-create if doesn't exist
    await ensurePageExists(slug);

    const page = await prisma.page.update({
      where: { slug },
      data: {
        draftContent: body.content,
        status: "DRAFT",
      },
    });

    return NextResponse.json({
      message: "הטיוטה נשמרה בהצלחה",
      status: page.status,
      updatedAt: page.updatedAt,
    });
  } catch (error) {
    console.error("PUT /api/content/[slug] error:", error);
    return NextResponse.json(
      { error: "שגיאה בשמירת הטיוטה" },
      { status: 500 }
    );
  }
}
