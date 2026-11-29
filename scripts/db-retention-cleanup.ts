// Weekly retention cleanup of tables that otherwise grow forever. Run by the
// xhostd sync scheduler (scripts/xhostd-sync-scheduler.ts) as its own process.
//
//   mcp_oauth_auth_codes     expired codes (10-minute TTL)
//   mcp_oauth_access_tokens  expired tokens
//   mcp_oauth_refresh_tokens expired tokens. Rotated ones are kept until they
//                            expire: a replay of one is how the token endpoint
//                            spots a leaked token and revokes the family.
//   mcp_usage                rows older than 12 months
//   api_key_logs             rows older than 24 months. The Privacy Protection
//                            (Data Security) Regulations keep access logs for
//                            24 months, so never shorten this.
//   Session (NextAuth)       expired sessions
//   Submission               contact submissions older than 24 months
//                            (createdAt; finding N5, owner-approved)
//   access_logs              rows older than 24 months (createdAt), the
//                            regulations' retention for access logs. Cut off a
//                            day past 24 months so app/DB clock skew can never
//                            hit the append-only trigger, which refuses to
//                            delete younger rows (and would fail the step).
//
// Run: npx tsx scripts/db-retention-cleanup.ts

import "dotenv/config";
import { prisma } from "../src/lib/prisma";
import { ACCESS_LOG_RETENTION_MONTHS } from "../src/lib/access-log";

function monthsAgo(months: number, from = new Date()): Date {
  const d = new Date(from);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d;
}

function daysBefore(d: Date, days: number): Date {
  return new Date(d.getTime() - days * 24 * 60 * 60 * 1000);
}

async function main() {
  const now = new Date();
  const steps: [string, () => Promise<{ count: number }>][] = [
    ["mcp_oauth_auth_codes (expired)", () => prisma.mcpOauthAuthCode.deleteMany({ where: { expiresAt: { lt: now } } })],
    ["mcp_oauth_access_tokens (expired)", () => prisma.mcpOauthAccessToken.deleteMany({ where: { expiresAt: { lt: now } } })],
    ["mcp_oauth_refresh_tokens (expired)", () => prisma.mcpOauthRefreshToken.deleteMany({ where: { expiresAt: { lt: now } } })],
    ["mcp_usage (> 12 months)", () => prisma.mcpUsage.deleteMany({ where: { createdAt: { lt: monthsAgo(12, now) } } })],
    ["api_key_logs (> 24 months)", () => prisma.apiKeyLog.deleteMany({ where: { createdAt: { lt: monthsAgo(24, now) } } })],
    ["sessions (expired)", () => prisma.session.deleteMany({ where: { expires: { lt: now } } })],
    ["submissions (> 24 months)", () => prisma.submission.deleteMany({ where: { createdAt: { lt: monthsAgo(24, now) } } })],
    [
      `access_logs (> ${ACCESS_LOG_RETENTION_MONTHS} months)`,
      () => prisma.accessLog.deleteMany({ where: { createdAt: { lt: daysBefore(monthsAgo(ACCESS_LOG_RETENTION_MONTHS, now), 1) } } }),
    ],
  ];

  // Each step on its own: one failing table doesn't stop the others.
  let failed = 0;
  for (const [label, run] of steps) {
    try {
      const { count } = await run();
      console.log(`[retention] ${label}: deleted ${count}`);
    } catch (err) {
      failed++;
      console.error(`[retention] ${label}: failed:`, err);
    }
  }

  console.log(`[retention] done; ${failed} step(s) failed`);
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
