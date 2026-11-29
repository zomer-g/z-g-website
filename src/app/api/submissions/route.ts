import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { submissionSchema } from "@/lib/validations";
import { readJsonBody } from "@/lib/request-body";
import { emailSubmission } from "@/lib/submission-email";
import { actorFromSession, idsDetail, logAccessOrRefuse } from "@/lib/access-log";

/* ---- GET /api/submissions ---- */

export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (session?.user?.role !== "ADMIN") {
      return NextResponse.json(
        { error: "נדרשת הזדהות לביצוע פעולה זו" },
        { status: 401 },
      );
    }

    const { searchParams } = req.nextUrl;
    const isReadParam = searchParams.get("isRead");
    // parseInt("abc") is NaN and Math.max(1, NaN) is NaN, which Prisma
    // rejects (500). Fall back to the defaults; cap page so skip stays an Int.
    const pageRaw = parseInt(searchParams.get("page") ?? "1", 10);
    const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.min(pageRaw, 100_000) : 1;
    const limitRaw = parseInt(searchParams.get("limit") ?? "20", 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, limitRaw)) : 20;
    const skip = (page - 1) * limit;

    const where =
      isReadParam !== null ? { isRead: isReadParam === "true" } : {};

    const [submissions, total] = await Promise.all([
      prisma.submission.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.submission.count({ where }),
    ]);

    // Logged before names, emails and messages leave; no row, no data (503).
    // One row per page, with the ids it showed, so "who viewed this
    // submission" can find it.
    const refused = await logAccessOrRefuse({
      actor: actorFromSession(session),
      action: "list",
      resourceType: "submission",
      count: submissions.length,
      details: {
        ...(isReadParam !== null ? { isRead: isReadParam === "true" } : {}),
        page,
        limit,
        ...idsDetail(submissions.map((s) => s.id)),
      },
      from: req,
    });
    if (refused) return refused;

    return NextResponse.json({
      submissions,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("GET /api/submissions error:", error);
    return NextResponse.json(
      { error: "שגיאה בטעינת הפניות" },
      { status: 500 },
    );
  }
}

/* ---- POST /api/submissions (Public) ---- */

// A global ceiling on stored submissions per day (UTC), on top of the per-IP
// limit: a flood from many addresses would otherwise fill the DB and the
// office inbox. In memory, so it resets on restart; fine for a single instance.
const DAILY_SUBMISSION_CAP = 200;
const daily = { day: "", count: 0, warned: false };

function dailyCapReached(): boolean {
  const today = new Date().toISOString().slice(0, 10);
  if (daily.day !== today) {
    daily.day = today;
    daily.count = 0;
    daily.warned = false;
  }
  return daily.count >= DAILY_SUBMISSION_CAP;
}

export async function POST(req: NextRequest) {
  try {
    const { rateLimit, getClientIp } = await import("@/lib/rate-limit");
    const limited = rateLimit(`submissions:${getClientIp(req)}`, { limit: 5, windowMs: 60_000 });
    if (limited) return limited;

    const parsedBody = await readJsonBody(req);
    if (!parsedBody.ok) return parsedBody.response;

    // Honeypot: the form's hidden "website" field is empty for people. A bot
    // that fills it gets the normal success answer, but nothing is stored or sent.
    const honeypot = (parsedBody.data as { website?: unknown } | null)?.website;
    if (typeof honeypot === "string" ? honeypot.trim() !== "" : honeypot != null) {
      return NextResponse.json({ message: "הפנייה נשלחה בהצלחה" }, { status: 200 });
    }

    const parsed = submissionSchema.safeParse(parsedBody.data);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "נתונים לא תקינים", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    if (dailyCapReached()) {
      // Warn once per day, not on every refused request of a flood.
      if (!daily.warned) {
        daily.warned = true;
        console.warn(
          `[submissions] daily cap of ${DAILY_SUBMISSION_CAP} reached; refusing until tomorrow (UTC)`,
        );
      }
      return NextResponse.json(
        { error: "התקבלו פניות רבות היום. נסו שוב מחר או התקשרו למשרד." },
        { status: 429 },
      );
    }

    const submission = await prisma.submission.create({
      data: parsed.data,
    });
    daily.count++;

    // Saved first; the email is a notification on top and never fails the form.
    await emailSubmission(submission);

    return NextResponse.json(
      { message: "הפנייה נשלחה בהצלחה", id: submission.id },
      { status: 201 },
    );
  } catch (error) {
    console.error("POST /api/submissions error:", error);
    return NextResponse.json(
      { error: "שגיאה בשליחת הפנייה. נסו שוב מאוחר יותר." },
      { status: 500 },
    );
  }
}
