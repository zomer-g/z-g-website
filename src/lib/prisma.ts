import { PrismaClient } from "@/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

function createPrismaClient() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL environment variable is not set");
  }
  // Without these, pg waits forever for a connection or a query when the DB is
  // slow or unreachable, so requests hang instead of failing fast and falling
  // back to default content. Each value can be overridden from the environment.
  const ms = (name: string, fallback: number) => {
    const v = Number(process.env[name]);
    return Number.isFinite(v) && v > 0 ? v : fallback;
  };
  const adapter = new PrismaPg({
    connectionString,
    max: ms("DB_POOL_MAX", 10),
    connectionTimeoutMillis: ms("DB_CONNECT_TIMEOUT_MS", 5_000),
    idleTimeoutMillis: ms("DB_IDLE_TIMEOUT_MS", 30_000),
    // Client-side, per query; generous so ingest/sync statements fit. NOT
    // statement_timeout: that is sent as a startup parameter, and the prod
    // connection pooler rejects it (08P01), failing every query.
    query_timeout: ms("DB_QUERY_TIMEOUT_MS", 60_000),
  });
  return new PrismaClient({ adapter });
}

export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
