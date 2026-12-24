// ai_generated_code: Multi-replica safe PostgreSQL-backed rate limiter with fast in-memory fallback
import { Request, Response, NextFunction } from 'express';
import { prisma } from '../prisma';
import { sendError } from '../response';

export interface RateLimitOptions {
  name: string;
  maxRequests: number;
  windowMs: number;
  keyGenerator?: (req: Request) => string;
}

const memoryBuckets = new Map<string, { count: number; resetAt: number }>();

// ai_generated_code: Pure sliding-window fallback used when DB is momentarily unavailable or in unit tests
function checkMemoryLimit(bucketKey: string, maxRequests: number, windowMs: number) {
  const now = Date.now();
  const existing = memoryBuckets.get(bucketKey);
  if (!existing || existing.resetAt <= now) {
    if (memoryBuckets.size > 10_000) {
      for (const [key, bucket] of memoryBuckets) {
        if (bucket.resetAt <= now) memoryBuckets.delete(key);
      }
    }
    memoryBuckets.set(bucketKey, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: maxRequests - 1, retryAfterSec: 0 };
  }
  existing.count += 1;
  const allowed = existing.count <= maxRequests;
  const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
  return { allowed, remaining: Math.max(0, maxRequests - existing.count), retryAfterSec };
}

// ai_generated_code: Create Express middleware enforcing per-key rate limits persisted in PostgreSQL
export function createRateLimiter(options: RateLimitOptions) {
  const { name, maxRequests, windowMs, keyGenerator } = options;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const clientKey = keyGenerator
      ? keyGenerator(req)
      : `${req.orgId || 'public'}:${req.user?.userId || req.ip || 'unknown'}`;
    const windowSlot = Math.floor(Date.now() / windowMs);
    const bucketKey = `rl:${name}:${clientKey}:${windowSlot}`;
    const resetAt = new Date((windowSlot + 1) * windowMs);

    try {
      const rows = await prisma.$queryRaw<Array<{ count: number }>>`
        INSERT INTO "rate_limit_buckets" ("id", "bucketKey", "count", "resetAt", "updatedAt")
        VALUES (gen_random_uuid(), ${bucketKey}, 1, ${resetAt}, NOW())
        ON CONFLICT ("bucketKey")
        DO UPDATE SET
          "count" = CASE
            WHEN "rate_limit_buckets"."resetAt" <= NOW() THEN 1
            ELSE "rate_limit_buckets"."count" + 1
          END,
          "resetAt" = CASE
            WHEN "rate_limit_buckets"."resetAt" <= NOW() THEN ${resetAt}
            ELSE "rate_limit_buckets"."resetAt"
          END,
          "updatedAt" = NOW()
        RETURNING "count"
      `;

      const count = rows[0]?.count ?? 1;
      const remaining = Math.max(0, maxRequests - count);
      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(remaining));

      if (count > maxRequests) {
        const retryAfterSec = Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        sendError(
          res,
          'RATE_LIMITED',
          `Too many requests to ${name}. Please retry in ${retryAfterSec}s.`,
          429
        );
        return;
      }
      next();
    } catch {
      // ai_generated_code: Graceful fallback to in-memory limiter if DB table is not migrated yet
      const mem = checkMemoryLimit(bucketKey, maxRequests, windowMs);
      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(mem.remaining));
      if (!mem.allowed) {
        res.setHeader('Retry-After', String(mem.retryAfterSec));
        sendError(
          res,
          'RATE_LIMITED',
          `Too many requests to ${name}. Please retry in ${mem.retryAfterSec}s.`,
          429
        );
        return;
      }
      next();
    }
  };
}
