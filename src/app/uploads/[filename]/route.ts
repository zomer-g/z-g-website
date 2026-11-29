import { NextRequest } from "next/server";
import { readFile, stat } from "fs/promises";
import path from "path";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { getPrivateFiles } from "@/lib/private-files";

/**
 * Serves uploaded files at /uploads/<filename>.
 *
 * Uploads made through /api/media/upload are stored in the uploaded_files
 * table, because the container filesystem is wiped on every deploy. Anything
 * not in the table is read from public/uploads as before: the git-committed
 * seed files, and any runtime upload still sitting on a Render disk.
 *
 * Why a route at all: `next start` only serves files that were in `public/` at
 * BUILD time. Seed files copied in before the build are served statically and
 * never reach this handler; every static miss falls through to it.
 */

export const dynamic = "force-dynamic";

const CONTENT_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

function notFound() {
  return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
}

/**
 * True when the client's If-None-Match already names this ETag. Handles a
 * comma-separated list, weak (W/) validators and "*".
 */
function etagMatches(req: NextRequest, etag: string): boolean {
  const header = req.headers.get("if-none-match");
  if (!header) return false;
  return header
    .split(",")
    .map((t) => t.trim().replace(/^W\//, ""))
    .some((t) => t === "*" || t === etag);
}

function cacheControl(isPrivate: boolean): string {
  // Short on purpose: an admin can hide a file at any time (/admin/files),
  // and a year-long immutable copy would outlive that. A hidden file that
  // an admin is viewing must not land in any shared cache at all.
  return isPrivate ? "private, no-store" : "public, max-age=3600";
}

function notModified(etag: string, isPrivate: boolean) {
  return new Response(null, {
    status: 304,
    headers: { ETag: etag, "Cache-Control": cacheControl(isPrivate) },
  });
}

function fileResponse(
  data: Uint8Array<ArrayBuffer>,
  contentType: string,
  filename: string,
  isPrivate: boolean,
  etag: string,
) {
  // The bytes go to Response as-is: wrapping them in a new Uint8Array would
  // copy the whole file (up to 10MB) again on every request.
  return new Response(data, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      ETag: etag,
      // next.config.ts sets this site-wide too; repeated here so an image
      // upload can never be sniffed into HTML even if that config changes.
      "X-Content-Type-Options": "nosniff",
      "Content-Length": String(data.length),
      "Cache-Control": cacheControl(isPrivate),
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(filename)}`,
      // An SVG is a document that can run script, and this is the site's own
      // origin: opened directly, it must not be able to act as the site.
      // `sandbox` keeps it rendering as an image but with no script and a
      // unique origin. Inside an <img> it renders the same either way.
      ...(contentType === "image/svg+xml"
        ? { "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:" }
        : {}),
    },
  });
}

/**
 * Files an admin marked non-public answer 404 to everyone but an admin.
 * proxy.ts enforces the same rule, but a proxy can be bypassed (Next.js has
 * shipped more than one such bug), so the route that actually hands out the
 * bytes checks for itself rather than trusting that the proxy ran.
 */
async function isPrivateAndNotAdmin(filename: string): Promise<{ isPrivate: boolean; deny: boolean }> {
  const isPrivate = (await getPrivateFiles()).has(filename);
  if (!isPrivate) return { isPrivate: false, deny: false };
  const session = await auth();
  return { isPrivate: true, deny: session?.user?.role !== "ADMIN" };
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ filename: string }> },
) {
  const { filename } = await params;

  // Reject anything that isn't a bare filename (no path traversal).
  if (
    !filename ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("..")
  ) {
    return notFound();
  }

  const { isPrivate, deny } = await isPrivateAndNotAdmin(filename);
  if (deny) return notFound();

  try {
    // Metadata first, so a revalidation that ends in 304 never loads the
    // bytes into this process. The ETag is a hash of the content computed in
    // Postgres: rows ARE updated in place (src/lib/upload-replace.ts), so size
    // or creation time would keep serving a replaced PDF from cache.
    const rows = await prisma.$queryRaw<{ h: string }[]>`
      SELECT md5(data) AS h FROM uploaded_files WHERE filename = ${filename}`;
    const meta = rows[0];
    if (meta) {
      const etag = `"u-${meta.h}"`;
      if (etagMatches(req, etag)) return notModified(etag, isPrivate);
      const stored = await prisma.uploadedFile.findUnique({
        where: { filename },
        select: { data: true, mimeType: true },
      });
      if (stored) {
        return fileResponse(stored.data, stored.mimeType, filename, isPrivate, etag);
      }
    }
  } catch (err) {
    // A database hiccup should not hide a file that is also on disk.
    console.error("GET /uploads: uploaded_files lookup failed:", err);
  }

  const uploadsDir = path.resolve(path.join(process.cwd(), "public", "uploads"));
  const filePath = path.resolve(path.join(uploadsDir, filename));

  // Ensure the resolved path stays inside the uploads directory.
  if (filePath !== uploadsDir && !filePath.startsWith(uploadsDir + path.sep)) {
    return notFound();
  }

  let data: Buffer<ArrayBuffer>;
  let etag: string;
  try {
    const st = await stat(filePath);
    etag = `"d-${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    if (etagMatches(req, etag)) return notModified(etag, isPrivate);
    data = await readFile(filePath);
  } catch {
    return notFound();
  }

  const ext = path.extname(filePath).toLowerCase();
  return fileResponse(
    data,
    CONTENT_TYPES[ext] ?? "application/octet-stream",
    filename,
    isPrivate,
    etag,
  );
}
