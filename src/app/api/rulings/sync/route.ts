/**
 * TAG-IT mirror sync — manual trigger + status.
 *
 * POST ?mode=full|incremental — kicks a sync in the background and returns
 * immediately (the run continues in-process). Admin session required, or the
 * x-sync-secret header matching MIRROR_SYNC_SECRET (for an external cron /
 * curl). Answers 409 when a sync is already running, in this process or in
 * another (the xhostd scheduler's jobs hold a per-scope lease in
 * tagit_sync_state); syncScope re-checks the lease per scope, so a race
 * between this check and the run still cannot overlap two walks.
 *
 * GET — sync state per scope (admin only).
 */
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { secretMatches } from "@/lib/shared-secret";
import {
  syncAllScopes,
  isSyncRunning,
  mirrorStates,
  mirrorScopes,
  activeSyncLeases,
} from "@/lib/rulings-mirror";

function alreadyRunning(mode: string, scopes: number[]) {
  return NextResponse.json(
    {
      started: false,
      running: true,
      mode,
      scopes,
      error: "סנכרון כבר רץ — נסו שוב כשיסתיים / A sync is already running; try again when it finishes",
    },
    { status: 409 },
  );
}

async function isAuthorized(req: NextRequest): Promise<boolean> {
  if (secretMatches(req.headers.get("x-sync-secret"), process.env.MIRROR_SYNC_SECRET)) return true;
  const session = await auth();
  return session?.user?.role === "ADMIN";
}

export async function POST(req: NextRequest) {
  if (!(await isAuthorized(req))) {
    return NextResponse.json({ error: "נדרשת הזדהות" }, { status: 401 });
  }
  const mode =
    new URL(req.url).searchParams.get("mode") === "full"
      ? ("full" as const)
      : ("incremental" as const);
  if (isSyncRunning()) return alreadyRunning(mode, []);
  let leased: number[];
  try {
    const mirrored = new Set(mirrorScopes());
    leased = (await activeSyncLeases()).filter((s) => mirrored.has(s));
  } catch (err) {
    console.error("rulings-mirror: lease check failed:", err);
    return NextResponse.json({ error: "DB unavailable" }, { status: 503 });
  }
  if (leased.length > 0) return alreadyRunning(mode, leased);
  // Fire and forget — progress is visible via GET.
  syncAllScopes(mode).catch((err) =>
    console.error("rulings-mirror: manual sync failed:", err),
  );
  return NextResponse.json({ started: true, mode });
}

export async function GET(req: NextRequest) {
  if (!(await isAuthorized(req))) {
    return NextResponse.json({ error: "נדרשת הזדהות" }, { status: 401 });
  }
  return NextResponse.json({
    running: isSyncRunning(),
    scopes: await mirrorStates(),
  });
}
