import { prisma } from "@/lib/prisma";
import type { ApiCaller } from "@/lib/api-keys";

/**
 * Emails the office when an API key changes something the public can see:
 * a PDF replaced with uploads:replace, or an edit to published content
 * (articles:edit, plilist:edit, milon:write, cases:write, media:write).
 * A leaked key could otherwise swap a court document or an article's text
 * silently; with an alert someone knows there is something to review or
 * restore (SECURITY-REPORT.md, N4). Draft-only changes are not reported.
 *
 * Sent through the same Google Apps Script relay as the contact-form email
 * (src/lib/submission-email.ts, scripts/submission-mail-relay.gs), which
 * mails a fixed recipient and takes a free subject/text/html. Its sender name
 * is fixed in the script ("פנייה מהאתר z-g.co.il"), so the subject starts with
 * "התראת אבטחה" to tell the two apart.
 *
 * Fire-and-forget: alertApiWrite() returns at once, never throws, and gives
 * the relay at most 15 seconds; a failure is only logged. The API call it
 * reports has already succeeded and must not wait on, or fail because of,
 * the email.
 */

export interface ApiWriteAlert {
  caller: ApiCaller;
  /** What happened, in Hebrew, e.g. "החלפת קובץ PDF". */
  action: string;
  /** The file name or slug that changed. */
  target: string;
  /** Extra label/value rows (title, sizes, backup name…). */
  details?: [string, string][];
  /** Site-relative admin path to review the change, e.g. /admin/posts/<id>. */
  reviewPath: string;
  /** Site-relative public path of the changed content, if any. */
  publicPath?: string;
  /** How to restore the previous version, in Hebrew. */
  restore: string;
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const oneLine = (s: unknown) => String(s ?? "").replace(/[\r\n]+/g, " ").trim();

const DROP = new Set(["id", "createdAt", "updatedAt", "data"]);

/**
 * The row as it was before an upsert, for the alert, where no revision is
 * kept (milon, case documents, media items): enough to put it back by hand.
 */
export function previousValues(row: Record<string, unknown>): string {
  const kept = Object.fromEntries(Object.entries(row).filter(([k]) => !DROP.has(k)));
  const json = JSON.stringify(kept);
  return json.length > 3000 ? `${json.slice(0, 3000)}…` : json;
}

// The relay insists on a well-formed Reply-To; point it at the office itself.
function replyToAddress(): string {
  const first = (process.env.ADMIN_EMAILS ?? "").split(",").map((e) => e.trim()).find(Boolean);
  return first && /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(first) ? first : "noreply@z-g.co.il";
}

async function send(a: ApiWriteAlert, at: Date): Promise<void> {
  const url = process.env.SUBMISSION_MAIL_RELAY_URL;
  const secret = process.env.SUBMISSION_MAIL_RELAY_SECRET;
  if (!url || !secret) {
    console.warn(`[admin-alert] relay not configured; alert for ${a.action} ${a.target} skipped`);
    return;
  }

  const key = await prisma.apiKey
    .findUnique({ where: { id: a.caller.keyId }, select: { name: true, prefix: true } })
    .catch(() => null);
  const keyLabel = key ? `${oneLine(key.name)} (${key.prefix}…)` : `מזהה ${a.caller.keyId}`;

  const site = process.env.SITE_URL ?? "https://www.z-g.co.il";
  const reviewUrl = `${site}${a.reviewPath}`;
  const keysUrl = `${site}/admin/api-keys`;
  const when = at.toLocaleString("he-IL", { timeZone: "Asia/Jerusalem" });

  const rows: [string, string][] = [
    ["פעולה", a.action],
    ["מה השתנה", a.target],
    ...(a.details ?? []).map(([k, v]) => [k, oneLine(v)] as [string, string]),
    ["מפתח API", keyLabel],
    ["מתי", when],
    ["מכתובת IP", a.caller.ip],
    ...(a.publicPath ? ([["בעמוד", `${site}${a.publicPath}`]] as [string, string][]) : []),
  ];

  const text =
    rows.map(([k, v]) => `${k}: ${v}`).join("\n") +
    `\n\nבדיקה: ${reviewUrl}\nשחזור: ${a.restore}\n\n` +
    `אם השינוי לא נעשה על ידך, בטל את המפתח מיד: ${keysUrl}`;

  const html = `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#1a202c">
<p style="margin:0 0 12px">מפתח API שינה תוכן שמוצג באתר.</p>
<table style="border-collapse:collapse;margin-bottom:16px">
${rows.map(([k, v]) => `<tr><td style="padding:2px 0 2px 12px;color:#64748b">${esc(k)}</td><td style="padding:2px 0">${esc(v)}</td></tr>`).join("\n")}
</table>
<p style="margin:0 0 6px">בדיקה: <a href="${esc(reviewUrl)}">${esc(reviewUrl)}</a></p>
<p style="margin:0 0 6px">שחזור: ${esc(a.restore)}</p>
<p style="margin-top:20px;font-size:13px;color:#64748b">אם השינוי לא נעשה על ידך, בטל את המפתח מיד: <a href="${esc(keysUrl)}">${esc(keysUrl)}</a></p>
</div>`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secret,
      replyTo: replyToAddress(),
      subject: oneLine(`התראת אבטחה: ${a.action} דרך API — ${a.target}`),
      text,
      html,
    }),
    redirect: "follow",
    signal: AbortSignal.timeout(15_000),
  });
  const out = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
  if (!res.ok || !out?.ok) {
    console.error(`[admin-alert] relay refused alert for ${a.target}: ${res.status} ${out?.error ?? ""}`);
  }
}

/** Sends the alert in the background. Returns immediately; never throws. */
export function alertApiWrite(a: ApiWriteAlert): void {
  const at = new Date();
  void send(a, at).catch((err) => console.error(`[admin-alert] failed for ${a.action} ${a.target}:`, err));
}
