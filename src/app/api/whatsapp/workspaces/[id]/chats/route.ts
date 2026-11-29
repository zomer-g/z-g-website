// /api/whatsapp/workspaces/[id]/chats — ADMIN-only.
//
// POST → upload a WhatsApp Chat Export ZIP for this workspace. Parses
// it server-side, writes one WhatsappChat row + N WhatsappMessage rows
// + M WhatsappMedia rows in a single transaction.
//
// We deliberately keep the parsed payload (potentially many MB of
// images) entirely in this handler's memory and never on disk. Render
// is ephemeral; the only persistence is the DB.

import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { parseWhatsappZip } from "@/lib/whatsapp-zip";

// Hard upper bound. WhatsApp typically caps a single chat export at
// ~100MB but exporters can produce larger archives.
// The server has a 256MB heap and the upload is held in memory several times
// (form data, buffer, inflated entries), so this has to stay well below it.
const MAX_UPLOAD_BYTES = 80 * 1024 * 1024;

// Increase the body-size limit explicitly so Next doesn't truncate a
// big multipart upload before our handler runs.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

// Media rows per multi-row insert, and a byte cap so one statement never
// carries tens of MB of bytea.
const MEDIA_BATCH_FILES = 50;
const MEDIA_BATCH_BYTES = 16 * 1024 * 1024;
// Batching makes a large import far faster, but it still writes every byte of
// the archive inside one transaction; keep the old 60s budget's headroom for
// a big chat on a slow link. maxDuration above is raised to match.
const IMPORT_TX_TIMEOUT_MS = 120_000;

async function requireAdmin() {
  const session = await auth();
  if (session?.user?.role !== "ADMIN") {
    return NextResponse.json({ error: "אין הרשאה" }, { status: 401 });
  }
  return null;
}

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const guard = await requireAdmin();
  if (guard) return guard;

  const { id } = await ctx.params;
  const ws = await prisma.whatsappWorkspace.findUnique({
    where: { id },
    select: { id: true },
  });
  if (!ws) return NextResponse.json({ error: "לא נמצא" }, { status: 404 });

  // Refuse before req.formData() buffers the whole body.
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_UPLOAD_BYTES + 1024 * 1024) {
    return NextResponse.json(
      { error: `הקובץ גדול מהמותר (${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB)` },
      { status: 413 },
    );
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch (err) {
    console.error("formData parse failed:", err);
    return NextResponse.json(
      { error: "לא ניתן לקרוא את הקובץ שהועלה" },
      { status: 400 },
    );
  }

  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json(
      { error: 'יש לצרף קובץ ZIP בשם "file"' },
      { status: 400 },
    );
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return NextResponse.json(
      { error: `הקובץ גדול מהמותר (${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB)` },
      { status: 413 },
    );
  }
  if (!/\.zip$/i.test(file.name)) {
    return NextResponse.json(
      { error: 'יש להעלות קובץ עם סיומת .zip' },
      { status: 400 },
    );
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  let parsed;
  try {
    parsed = await parseWhatsappZip(buffer);
  } catch (err) {
    console.error("parseWhatsappZip failed:", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "נכשל ניתוח קובץ ה-ZIP",
      },
      { status: 400 },
    );
  }

  if (parsed.messages.length === 0) {
    return NextResponse.json(
      { error: "לא נמצאו הודעות בקובץ" },
      { status: 400 },
    );
  }

  const firstAt = parsed.messages[0]?.timestamp ?? null;
  const lastAt = parsed.messages[parsed.messages.length - 1]?.timestamp ?? null;

  // One transaction: chat → media (with filename→id map) → messages.
  // If anything fails mid-way nothing lands and we don't leave half a
  // chat in the DB. It stays a single transaction on purpose: messages
  // link to the media ids, and a partial import would be worse than none.
  // Media go in as multi-row inserts (MEDIA_BATCH_FILES at a time, or fewer
  // when the files are large) instead of one round trip per file, which is
  // what pushed a ~1,500-attachment chat past the timeout.
  let created: { id: string };
  try {
    created = await prisma.$transaction(
      async (tx) => {
        const chat = await tx.whatsappChat.create({
          data: {
            workspaceId: id,
            contactName: parsed.contactName || "ללא שם",
            zipFilename: file.name,
            messageCount: parsed.messages.length,
            firstAt,
            lastAt,
          },
          select: { id: true },
        });

        const mediaByFilename = new Map<string, string>();
        let batch: typeof parsed.media = [];
        let batchBytes = 0;
        const flush = async () => {
          if (batch.length === 0) return;
          const rows = await tx.whatsappMedia.createManyAndReturn({
            data: batch.map((m) => ({
              chatId: chat.id,
              filename: m.filename,
              mimeType: m.mimeType,
              size: m.size,
              data: m.data,
            })),
            select: { id: true, filename: true },
          });
          for (const row of rows) mediaByFilename.set(row.filename, row.id);
          batch = [];
          batchBytes = 0;
        };
        for (const m of parsed.media) {
          if (
            batch.length >= MEDIA_BATCH_FILES ||
            (batch.length > 0 && batchBytes + m.size > MEDIA_BATCH_BYTES)
          ) {
            await flush();
          }
          batch.push(m);
          batchBytes += m.size;
        }
        await flush();

        await tx.whatsappMessage.createMany({
          data: parsed.messages.map((msg, idx) => ({
            chatId: chat.id,
            timestamp: msg.timestamp,
            sender: msg.sender,
            isSystem: msg.isSystem,
            text: msg.text,
            mediaId: msg.mediaFilename
              ? mediaByFilename.get(msg.mediaFilename) ?? null
              : null,
            order: idx,
          })),
        });

        return chat;
      },
      { timeout: IMPORT_TX_TIMEOUT_MS, maxWait: 5_000 },
    );
  } catch (err) {
    console.error("WhatsApp import transaction failed:", err);
    return NextResponse.json(
      { error: "שמירת הצ'אט במסד הנתונים נכשלה, ולא נשמר ממנו דבר. נסו שוב, ואם זה חוזר, פצלו את הייצוא לקובץ קטן יותר." },
      { status: 500 },
    );
  }

  return NextResponse.json(
    {
      chat: {
        id: created.id,
        contactName: parsed.contactName,
        messageCount: parsed.messages.length,
        mediaCount: parsed.media.length,
      },
    },
    { status: 201 },
  );
}
