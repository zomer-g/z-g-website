import { NextResponse } from "next/server";

/**
 * The public answer when TAG-IT returns an error. Its own error text can name
 * internal fields and filters, so it goes to the server log only.
 * `upstreamStatus` stays: the monitor uses it to tell a bad query from an outage.
 */
export function upstreamErrorResponse(source: string, err: { status: number; body: string }) {
  console.error(`${source}: TAG-IT answered ${err.status}: ${err.body.slice(0, 500)}`);
  return NextResponse.json(
    { error: "שגיאה זמנית בטעינת הנתונים. אפשר לנסות שוב בעוד כמה דקות.", upstreamStatus: err.status },
    { status: 502 },
  );
}
