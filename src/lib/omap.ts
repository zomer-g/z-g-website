/**
 * Embeds of "מפה לעם" (omap.org.il) inside article content.
 *
 * The editor stores only the iframe's src, and both the editor and the public
 * renderer pass it through here, so nothing but omap.org.il/embed can ever be
 * framed — the CSP's frame-src allows that one origin and no other map host.
 */

export const OMAP_ORIGIN = "https://omap.org.il";

/**
 * Accepts what an author is likely to paste — the embed code from the map's
 * "שיתוף" button, a plain map URL (https://omap.org.il/?m=sight#map=13/31.77/35.21)
 * or an embed URL — and returns the embed src, or null if it is not an
 * omap.org.il address.
 */
export function omapEmbedSrc(input: string | null | undefined): string | null {
  if (!input) return null;
  let raw = input.trim();

  // Embed code: take the src out of the <iframe>.
  const srcMatch = raw.match(/src\s*=\s*["']([^"']+)["']/i);
  if (srcMatch) raw = srcMatch[1].replace(/&amp;/g, "&");

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "omap.org.il" || url.port) {
    return null;
  }

  // A map link becomes the same view under /embed.
  const path = url.pathname.replace(/\/+$/, "");
  if (path !== "" && path !== "/embed") return null;

  return `${OMAP_ORIGIN}/embed${url.search}${url.hash}`;
}
