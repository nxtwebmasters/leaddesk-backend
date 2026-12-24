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
const HEARTBEAT_MS = 60_000;
const MAX_PARALLEL_JOBS = 5;

export class JobQueueService {
  private static handlers = new Map<string, JobHandler>();
  private static activeJobs = 0;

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
      if (existing) return existing;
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
    }).catch(async (err) => {
      // Another request added the same job between the check and the insert
      const existing =
        err?.code === 'P2002' && input.idempotencyKey
          ? await prisma.backgroundJob.findUnique({ where: { idempotencyKey: input.idempotencyKey } })
          : null;
      if (existing) return existing;
      throw err;
    });
  }

  // ai_generated_code: a periodic job is skipped while the previous one of its type is still waiting or running
  public static async enqueuePeriodic(input: EnqueueJobInput) {
    const open = await prisma.backgroundJob.findFirst({
      where: { type: input.type, status: { in: ['PENDING', 'RUNNING'] } },
      select: { id: true },
    });
    return open ? null : this.enqueue(input);
  }

  // ai_generated_code: Reclaim stale jobs locked longer than 10 minutes by crashed worker instances
  public static async reclaimStaleLocks(staleMinutes = 10): Promise<number> {
    const cutoff = new Date(Date.now() - staleMinutes * 60 * 1000);
    // A job that keeps stopping its worker must not be restarted forever
    await prisma.$executeRaw`
      UPDATE "background_jobs"
      SET "status" = 'DEAD_LETTER', "lockedAt" = NULL, "lockedBy" = NULL, "updatedAt" = NOW(),
          "lastError" = 'The worker stopped while running this job.'
      WHERE "status" = 'RUNNING' AND "lockedAt" < ${cutoff} AND "attempts" >= "maxAttempts"
    `;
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

  // ai_generated_code: Claim due background jobs and run them side by side, so one long job does not hold up the others
  public static async processDueJobs(batchSize = MAX_PARALLEL_JOBS): Promise<{ processed: number; failed: number }> {
    const freeSlots = Math.min(batchSize, MAX_PARALLEL_JOBS - this.activeJobs);
    if (freeSlots <= 0) return { processed: 0, failed: 0 };
    this.activeJobs += freeSlots;
    let reserved = freeSlots;
    try {
      await this.reclaimStaleLocks(10);
      const jobs = await this.claimBatch(freeSlots);
      this.activeJobs -= freeSlots - jobs.length;
      reserved = jobs.length;
      const results = await Promise.all(
        jobs.map(async (job) => {
          try {
            return await this.runJob(job);
          } finally {
            this.activeJobs--;
            reserved--;
          }
        })
      );
      const processed = results.filter(Boolean).length;
      return { processed, failed: results.length - processed };
    } finally {
      this.activeJobs -= reserved;
    }
  }

  // Runs one claimed job. The lock is renewed while it runs, so another worker does not start it a second time.
  private static async runJob(job: {
    id: string;
    orgId: string | null;
    type: string;
    payload: any;
    attempts: number;
    maxAttempts: number;
  }): Promise<boolean> {
    const owned = { id: job.id, lockedBy: WORKER_ID };
    const heartbeat = setInterval(() => {
      prisma.backgroundJob
        .updateMany({ where: owned, data: { lockedAt: new Date() } })
        .catch((err) => console.error(`Job heartbeat failed for ${job.id}:`, err.message));
    }, HEARTBEAT_MS);

    try {
      const handler = this.handlers.get(job.type);
      if (!handler) throw new Error(`No handler registered for job type "${job.type}"`);
      await handler(job.payload, { id: job.id, orgId: job.orgId, type: job.type, attempts: job.attempts });
      await prisma.backgroundJob.updateMany({
        where: owned,
        data: { status: 'COMPLETED', completedAt: new Date(), lockedAt: null, lockedBy: null, lastError: null },
      });
      return true;
    } catch (err: any) {
      const message = err?.message || String(err);
      const exhausted = job.attempts >= job.maxAttempts;
      // ai_generated_code: Exponential backoff (30s, 2m, 8m, 32m...) before moving to DEAD_LETTER
      const backoffMs = Math.min(60 * 60 * 1000, 30_000 * Math.pow(4, Math.max(0, job.attempts - 1)));
      console.error(`Background job ${job.type} (${job.id}) failed on attempt ${job.attempts}: ${message}`);
      await prisma.backgroundJob
        .updateMany({
          where: owned,
          data: {
            status: exhausted ? 'DEAD_LETTER' : 'PENDING',
            runAt: exhausted ? new Date() : new Date(Date.now() + backoffMs),
            lockedAt: null,
            lockedBy: null,
            lastError: message.slice(0, 2000),
          },
        })
        .catch((saveErr) => console.error(`Could not save the result of job ${job.id}:`, saveErr.message));
      return false;
    } finally {
      clearInterval(heartbeat);
    }
  }

  // ai_generated_code: On shutdown, hand unfinished jobs back so another worker can start them at once
  public static async releaseOwnedJobs(): Promise<void> {
    await prisma.$executeRaw`
      UPDATE "background_jobs"
      SET "status" = 'PENDING', "lockedAt" = NULL, "lockedBy" = NULL,
          "attempts" = GREATEST("attempts" - 1, 0), "updatedAt" = NOW()
      WHERE "status" = 'RUNNING' AND "lockedBy" = ${WORKER_ID}
    `;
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
