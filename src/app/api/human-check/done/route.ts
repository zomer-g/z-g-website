import { messagePage } from "@/lib/file-guard";

export const dynamic = "force-dynamic";

/** Shown for a moment after a passed check, until human-fetch.ts closes the overlay. */
export async function GET() {
  return messagePage("תודה, אפשר להמשיך.", 200);
}
