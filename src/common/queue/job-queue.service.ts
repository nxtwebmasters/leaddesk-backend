// ai_generated_code: PostgreSQL-first durable BackgroundJob queue using FOR UPDATE SKIP LOCKED (no Redis required)
import os from 'os';
import { prisma } from '../prisma';

export type JobHandler = (payload: any, job: { id: string; orgId: string | null; type: string; attempts: number }) => Promise<void>;

export interface EnqueueJobInput {
  orgId?: string | null;
  type: string;
  payload: Record<string, any>;
  runAt?: Date;
  maxAttempts?: number;
  idempotencyKey?: string;
}

const WORKER_ID = `${os.hostname()}-${process.pid}`;

export class JobQueueService {
  private static handlers = new Map<string, JobHandler>();

  // ai_generated_code: Register an async handler function for a specific background job type
  public static registerHandler(type: string, handler: JobHandler): void {
    this.handlers.set(type, handler);
  }

  // ai_generated_code: Enqueue a durable background job with optional idempotency key deduplication
  public static async enqueue(input: EnqueueJobInput) {
    if (input.idempotencyKey) {
      const existing = await prisma.backgroundJob.findUnique({
        where: { idempotencyKey: input.idempotencyKey },
      });
      if (existing && (existing.status === 'PENDING' || existing.status === 'RUNNING' || existing.status === 'COMPLETED')) {
        return existing;
      }
    }

    return prisma.backgroundJob.create({
      data: {
        orgId: input.orgId || null,
        type: input.type,
        payload: input.payload as any,
        status: 'PENDING',
        runAt: input.runAt || new Date(),
        maxAttempts: input.maxAttempts ?? 5,
        idempotencyKey: input.idempotencyKey || null,
      },
    });
  }

  // ai_generated_code: Reclaim stale jobs locked longer than 10 minutes by crashed worker instances
  public static async reclaimStaleLocks(staleMinutes = 10): Promise<number> {
    const cutoff = new Date(Date.now() - staleMinutes * 60 * 1000);
    const res = await prisma.backgroundJob.updateMany({
      where: {
        status: 'RUNNING',
        lockedAt: { lt: cutoff },
      },
      data: {
        status: 'PENDING',
        lockedAt: null,
        lockedBy: null,
      },
    });
    return res.count;
  }

  // ai_generated_code: Atomically claim up to batchSize due jobs using PostgreSQL FOR UPDATE SKIP LOCKED
  public static async claimBatch(batchSize = 5) {
    const types = Array.from(this.handlers.keys());
    if (types.length === 0) return [];

    return prisma.$transaction(async (tx) => {
      const claimed = await tx.$queryRaw<
        Array<{ id: string; orgId: string | null; type: string; payload: any; attempts: number; maxAttempts: number }>
      >`
        WITH next_jobs AS (
          SELECT "id"
          FROM "background_jobs"
          WHERE "status" = 'PENDING'
            AND "runAt" <= NOW()
            AND "type" = ANY(${types}::text[])
          ORDER BY "runAt" ASC
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE "background_jobs" j
        SET "status" = 'RUNNING',
            "lockedAt" = NOW(),
            "lockedBy" = ${WORKER_ID},
            "attempts" = j."attempts" + 1,
            "updatedAt" = NOW()
        FROM next_jobs
        WHERE j."id" = next_jobs."id"
        RETURNING j."id", j."orgId", j."type", j."payload", j."attempts", j."maxAttempts"
      `;
      return claimed;
    });
  }

  // ai_generated_code: Claim and execute due background jobs with exponential backoff and dead-letter transition
  public static async processDueJobs(batchSize = 5): Promise<{ processed: number; failed: number }> {
    await this.reclaimStaleLocks(10).catch(() => 0);
    const jobs = await this.claimBatch(batchSize).catch(() => []);
    let processed = 0;
    let failed = 0;

    for (const job of jobs) {
      const handler = this.handlers.get(job.type);
      if (!handler) {
        await prisma.backgroundJob.update({
          where: { id: job.id },
          data: { status: 'DEAD_LETTER', lastError: `No handler registered for job type "${job.type}"` },
        });
        failed++;
        continue;
      }

      try {
        await handler(job.payload, {
          id: job.id,
          orgId: job.orgId,
          type: job.type,
          attempts: job.attempts,
        });
        await prisma.backgroundJob.update({
          where: { id: job.id },
          data: {
            status: 'COMPLETED',
            completedAt: new Date(),
            lockedAt: null,
            lockedBy: null,
            lastError: null,
          },
        });
        processed++;
      } catch (err: any) {
        const message = err?.message || String(err);
        const exhausted = job.attempts >= job.maxAttempts;
        // ai_generated_code: Exponential backoff (30s, 2m, 8m, 32m...) before moving to DEAD_LETTER
        const backoffMs = Math.min(60 * 60 * 1000, 30_000 * Math.pow(4, Math.max(0, job.attempts - 1)));
        await prisma.backgroundJob.update({
          where: { id: job.id },
          data: {
            status: exhausted ? 'DEAD_LETTER' : 'PENDING',
            runAt: exhausted ? new Date() : new Date(Date.now() + backoffMs),
            lockedAt: null,
            lockedBy: null,
            lastError: message.slice(0, 2000),
          },
        });
        failed++;
      }
    }

    return { processed, failed };
  }

  // ai_generated_code: Inspect queued, failed, and dead-letter jobs for an organization
  public static async listJobs(orgId: string, status?: string, limit = 50) {
    return prisma.backgroundJob.findMany({
      where: {
        orgId,
        ...(status ? { status } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(200, Math.max(1, limit)),
    });
  }

  // ai_generated_code: Requeue a dead-letter job for another attempt
  public static async retryDeadLetter(orgId: string, jobId: string) {
    const job = await prisma.backgroundJob.findFirst({ where: { id: jobId, orgId } });
    if (!job) throw new Error('Background job not found');
    return prisma.backgroundJob.update({
      where: { id: job.id },
      data: {
        status: 'PENDING',
        attempts: 0,
        runAt: new Date(),
        lastError: null,
        lockedAt: null,
        lockedBy: null,
      },
    });
  }
}
