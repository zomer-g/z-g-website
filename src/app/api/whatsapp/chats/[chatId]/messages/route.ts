// /api/whatsapp/chats/[chatId]/messages
//
// Read-side endpoint used by the workspace shell. Returns the chat's
// messages paginated by `skip`/`limit`, with media METADATA only — no
// bytes. The bytes are served per-message by /api/whatsapp/media/[id]
// which performs its own access check.
//
// Gated by requireChatAccess: anonymous → 401, logged-in-but-no-access
// → 404 (no enumeration leak).

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireChatAccess } from "@/lib/whatsapp-auth";
import { logAccessOrRefuse } from "@/lib/access-log";

const DEFAULT_LIMIT = 1000;
const MAX_LIMIT = 5000;

export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ chatId: string }> },
) {
  const { chatId } = await ctx.params;
  const gate = await requireChatAccess(chatId);
  if ("response" in gate) return gate.response;

  const sp = req.nextUrl.searchParams;
  const skipRaw = Number(sp.get("skip"));
  const limitRaw = Number(sp.get("limit"));
  const skip = Number.isFinite(skipRaw) && skipRaw > 0 ? Math.floor(skipRaw) : 0;
  const limit =
    Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.min(Math.floor(limitRaw), MAX_LIMIT)
      : DEFAULT_LIMIT;

  // Hidden messages: admins see them all (with the isHidden flag so the
  // UI can fade + show a toggle). Allowlisted guests see only non-hidden
  // rows — the data is filtered out at the query level so hidden text
  // never lands in their browser.
  const where = gate.access.isAdmin
    ? { chatId }
    : { chatId, isHidden: false };

  const [total, messages] = await Promise.all([
    prisma.whatsappMessage.count({ where }),
    prisma.whatsappMessage.findMany({
      where,
      orderBy: { order: "asc" },
      skip,
      take: limit,
      select: {
        id: true,
        timestamp: true,
        sender: true,
        isSystem: true,
        isHidden: true,
        isStarred: true,
        text: true,
        media: {
          select: {
            id: true,
            filename: true,
            mimeType: true,
            size: true,
          },
        },
      },
    }),
  ]);

  // Logged before the messages leave the server; no row, no data (503).
  const refused = await logAccessOrRefuse({
    actor: gate.access,
    action: "list",
    resourceType: "whatsapp_chat",
    resourceId: chatId,
    count: messages.length,
    details: { workspaceId: gate.workspace.id, skip, limit },
    from: req,
  });
  if (refused) return refused;

  return NextResponse.json(
    {
      total,
      skip,
      limit,
      isAdmin: gate.access.isAdmin,
      items: messages.map((m) => ({
        id: m.id,
        timestamp: m.timestamp.toISOString(),
        sender: m.sender,
        isSystem: m.isSystem,
        // Only surface isHidden to admins — guests never see hidden rows
        // anyway, so including the flag would be misleading noise.
        isHidden: gate.access.isAdmin ? m.isHidden : false,
        // Favorites are an admin working-aid — gated like isHidden.
        isStarred: gate.access.isAdmin ? m.isStarred : false,
        text: m.text,
        media: m.media,
      })),
    },
    {
      // Per-user content — every byte that flows through here is keyed
      // to the session. Make sure nothing along the way caches it.
      headers: { "Cache-Control": "private, no-store" },
    },
  );
}
