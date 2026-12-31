/**
 * Google sign-in for visitors, run by the hosting platform (xhostd).
 *
 * The platform mounts /xhost-auth/* in front of the app and, after a sign-in,
 * sets the cookie __Host-xhost_id: an RS256 JWT, valid for one day, for the
 * hostname the visitor signed in on. It blocks nothing by itself, so the check
 * below is the only one. This is separate from NextAuth (src/lib/auth.ts),
 * which is for the admin and invited guests.
 *
 * Nothing about the visitor is stored or logged here.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { SITE_ORIGIN } from "@/lib/site";

const ISSUER = "https://auth.xhostd.com";
export const XHOST_COOKIE = "__Host-xhost_id";

/** Keeps the keys in memory and re-reads them when a token names an unknown one. */
const platformKeys = createRemoteJWKSet(new URL(`${ISSUER}/xhost-auth/jwks`), {
  timeoutDuration: 5_000,
});

/** True for a genuine, unexpired sign-in to this site. Any failure is "not signed in". */
export async function isSignedInVisitor(
  token: string | undefined,
  keys: JWTVerifyGetKey = platformKeys,
): Promise<boolean> {
  if (!token) return false;
  try {
    const { payload } = await jwtVerify(token, keys, {
      algorithms: ["RS256"],
      issuer: ISSUER,
      // Fixed, not read from the Host header, so a token from another site
      // on the platform is never accepted. The bare domain redirects to www.
      audience: new URL(SITE_ORIGIN).hostname,
      requiredClaims: ["exp", "sub", "email"],
      clockTolerance: 60,
    });
    return !!payload.sub;
  } catch (err) {
    console.warn("[sign-in] cookie rejected:", (err as { code?: string }).code ?? "unknown");
    return false;
  }
}
