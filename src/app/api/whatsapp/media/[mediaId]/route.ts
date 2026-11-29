// /api/whatsapp/media/[mediaId]
//
// Streams a single media file (image / audio / pdf / docx) from the
// WhatsappMedia table. This is the only endpoint that touches the
// actual Bytes column. Every other read intentionally omits `data`
// from its select to keep payloads small.
//
// Access path: media → chat → workspace → access check. Implemented
// inside requireMediaAccess so the same logic is shared with any future
// route that streams attached files.
//
// Response headers:
//   - Content-Type: detected MIME from upload time (default
//     application/octet-stream for unknown extensions).
//   - Content-Disposition: inline so the browser previews images/PDFs.
//     The filename is RFC-5987 percent-encoded so Hebrew filenames
//     don't break the header.
//   - Cache-Control: private, no-store — never share this across users
//     or proxies. The auth check is per-request.

import { NextRequest, NextResponse } from "next/server";
import { requireMediaAccess } from "@/lib/whatsapp-auth";
import { logAccessOrRefuse } from "@/lib/access-log";

export const dynamic = "force-dynamic";

function contentDisposition(filename: string): string {
  // ASCII-safe fallback for the legacy `filename=` param + a UTF-8
  // version for modern clients (RFC 5987).
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_");
  const encoded = encodeURIComponent(filename);
  return `inline; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// True when the client's If-None-Match already names this ETag (handles a
// comma-separated list, weak W/ validators and "*").
function etagMatches(req: NextRequest, etag: string): boolean {
  const header = req.headers.get("if-none-match");
  if (!header) return false;
  return header
    .split(",")
    .map((t) => t.trim().replace(/^W\//, ""))
    .some((t) => t === "*" || t === etag);
}

export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ mediaId: string }> },
) {
  const { mediaId } = await ctx.params;
  const gate = await requireMediaAccess(mediaId);
  if ("response" in gate) return gate.response;
  const { media } = gate;

  // Media rows are written once at import and never updated, so id + size
  // identify the bytes.
  const etag = `"wa-${media.id}-${media.size.toString(16)}"`;
  if (etagMatches(req, etag)) {
    return new NextResponse(null, {
      status: 304,
      headers: { ETag: etag, "Cache-Control": "private, no-store" },
    });
  }

  // Logged only when the bytes are sent (a 304 above sends none), and before
  // they are; no row, no file (503).
  const refused = await logAccessOrRefuse({
    actor: gate.access,
    action: "download",
    resourceType: "whatsapp_media",
    resourceId: media.id,
    details: { filename: media.filename.slice(0, 200), size: media.size },
    from: req,
  });
  if (refused) return refused;

  // Hand the Buffer to the response as-is: wrapping it in a new Uint8Array
  // copied the whole file (video up to 100MB) once more per request.
  // (Buffer.from never returns a SharedArrayBuffer-backed buffer, so the
  // narrower type is sound.)
  return new NextResponse(media.data as Buffer<ArrayBuffer>, {
    status: 200,
    headers: {
      "Content-Type": media.mimeType || "application/octet-stream",
      ETag: etag,
      "Content-Length": String(media.size),
      "Content-Disposition": contentDisposition(media.filename),
      "Cache-Control": "private, no-store",
    },
  });
}
